/**
 * journeys.js — בונה פלואו (ManyChat-style): זמן-הריצה.
 *
 * שלושה שערי כניסה:
 *   1. handleJourneyHook  — webhook זמן-אמת מ-Chatwoot (message_created / conversation_created):
 *                           טריגרים, קליטת תשובות, זיהוי השתלטות נציג. עונה מיד — לא ממתין ל-tick.
 *   2. reconcileJourneys  — ה-tick (60s): השהיות שהבשילו, פולואפים כשאין מענה, וסריקת-גיבוי
 *                           להודעות שה-webhook פספס (watermark על last_inbound_message_id).
 *   3. handleJourneysAction — פעולות ה-UI (jrn_*): CRUD דרך ה-RPCs של מיגרציה 033 + הפעלה ידנית.
 *
 * הגרף: { nodes: [{id, type, data}], edges: [{source, target, sourceHandle}] }.
 * טיפוסי צמתים: trigger | message | question | buttons | condition | delay | action | webhook | handoff.
 * מצב הריצה חי ב-drip.journey_runs — צומת נוכחי, תשובות, ותזמון הפעולה הבאה.
 */
import { createHmac } from 'node:crypto';
import { lookup as resolveHost } from 'node:dns';
import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { isOptOut } from './compliance.js';
import { isNoSendNow, accountQuietWindow } from './schedule.js';
import { HUMAN_OUTGOING_SQL } from './reads.js';

const LIVE = ['active', 'waiting_answer', 'waiting_delay'];

// 🔒 סוד ה-hook הספציפי לחשבון: HMAC(master, account_id). כל חשבון מקבל נתיב-webhook
// משלו, כך שחשיפת הסוד של דייר אחד (שרואה אותו ב-Settings→Integrations) לא מאפשרת זיוף
// אירועים עבור דייר אחר — צריך את סוד-האב כדי לחשב HMAC של חשבון אחר.
export function perAccountHookToken(masterSecret, accountId) {
  return createHmac('sha256', String(masterSecret)).update(String(accountId)).digest('hex');
}
// ולידציות תשובה: מספר/מייל/טלפון — רשימה סגורה קטנה; 'text' מקבל הכל.
const VALIDATORS = {
  text: (t) => t.trim().length > 0,
  number: (t) => /^[\d\s.,+-]+$/.test(t.trim()) && /\d/.test(t),
  // 320 = 64 + @ + 255, the longest address there is. The pattern is slow on a longer text.
  email: (t) => t.trim().length <= 320 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(t.trim()),
  phone: (t) => /^[+\d][\d\s()-]{6,}$/.test(t.trim()),
};
const MAX_INVALID_RETRIES = 5; // מעצור לולאת "תשובה לא תקינה" (בוט מול בוט)

// ── עזרי גרף ──
export function startNodeOf(graph) {
  const nodes = graph?.nodes || [];
  const edges = graph?.edges || [];
  const trigger = nodes.find((n) => n.type === 'trigger');
  if (trigger) {
    const e = edges.find((x) => x.source === trigger.id);
    return e ? e.target : null;
  }
  const hasIncoming = new Set(edges.map((e) => e.target));
  return nodes.find((n) => !hasIncoming.has(n.id))?.id || nodes[0]?.id || null;
}

export function nextNodeId(graph, nodeId, handle = null) {
  const edges = (graph?.edges || []).filter((e) => e.source === nodeId);
  if (!edges.length) return null;
  if (handle != null) {
    const m = edges.find((e) => String(e.sourceHandle ?? '') === String(handle));
    if (m) return m.target;
    // handle מבוקש ולא מחווט: נופלים רק לקשת ברירת-המחדל (בלי handle). קשת של
    // אפשרות/ענף אחר היא ניתוב שגוי — עדיף לסיים את הפלואו מאשר לנתב לא נכון.
    const def = edges.find((e) => e.sourceHandle == null);
    return def ? def.target : null;
  }
  // fallback: קשת בלי handle (צומת עם יציאה אחת)
  return (edges.find((e) => e.sourceHandle == null) || edges[0]).target;
}

const nodeById = (graph, id) => (graph?.nodes || []).find((n) => n.id === id) || null;

// ── תבניות טקסט: {{שם}}/{{name}}, {{טלפון}}/{{phone}}, {{answers.key}} או {{key}} ──
// {{key}} נפתר לפי: תשובות שנאספו בפלואו → שדות מותאמים של איש הקשר → ריק.
export function renderText(text, { contact = {}, answers = {} } = {}) {
  return String(text || '').replace(/\{\{([^{}]+)\}\}/g, (_m, raw) => {
    const key = raw.trim();
    if (['שם', 'name'].includes(key)) return contact.name || '';
    if (['טלפון', 'phone'].includes(key)) return contact.phone || '';
    if (['מייל', 'email'].includes(key)) return contact.email || '';
    const k = key.replace(/^answers\./, '');
    if (answers[k] != null) return String(answers[k]);
    const ca = contact.custom_attributes || {};
    return ca[k] != null ? String(ca[k]) : '';
  });
}

export function validateAnswer(kind, text) {
  const v = VALIDATORS[kind] || VALIDATORS.text;
  return v(String(text || ''));
}

// כפתורים אמיתיים רק בערוץ ה-Cloud API הרשמי; בכל ערוץ אחר — נפילה לרשימה ממוספרת.
const channelSupportsButtons = (channelType) => channelType === 'Channel::Whatsapp';

// סוג הערוץ של השיחה עצמה (לא של תיבת הטריגר): פלואו יכול לחול על כמה תיבות מסוגים
// שונים — ההחלטה "כפתורים אמיתיים או ממוספרים" חייבת להתקבל פר-שיחה. נשמר על הריצה
// (run._channelType) כדי לשאול פעם אחת לכל ביצוע.
async function channelTypeFor(query, accountId, displayId) {
  const rows = await query(
    `SELECT i.channel_type
       FROM public.conversations c JOIN public.inboxes i ON i.id = c.inbox_id
      WHERE c.account_id = $1 AND c.display_id = $2 LIMIT 1`,
    [accountId, displayId]
  );
  return rows[0]?.channel_type || '';
}

export function numberedFallback(text, options) {
  const lines = options.map((o, i) => `${i + 1}) ${o.title}`);
  return `${text}\n${lines.join('\n')}\nהשיבו במספר או בטקסט של האפשרות.`;
}

/** פענוח תשובת בחירה: מספר סידורי, כותרת מלאה, value, או הכלה חלקית (יחידה). */
export function matchOption(options, text) {
  const t = String(text || '').trim();
  const idx = Number(t);
  if (Number.isInteger(idx) && idx >= 1 && idx <= options.length) return options[idx - 1];
  const byTitle = options.find((o) => o.title.trim() === t || String(o.value ?? '').trim() === t);
  if (byTitle) return byTitle;
  const contains = options.filter((o) => t && o.title.includes(t));
  return contains.length === 1 ? contains[0] : null;
}

// ── DB helpers ──
// pg מחזיר bigint כמחרוזת — מנרמלים את השדות המספריים של ריצה פעם אחת, במקור.
const toRun = (r) => r && ({
  ...r,
  display_id: Number(r.display_id),
  contact_id: r.contact_id == null ? null : Number(r.contact_id),
  last_inbound_message_id: Number(r.last_inbound_message_id || 0),
  retry_count: Number(r.retry_count || 0),
});

async function getRun(query, accountId, displayId) {
  const rows = await query(
    `SELECT * FROM drip.journey_runs
      WHERE account_id = $1 AND display_id = $2 AND status = ANY($3)
      LIMIT 1`,
    [accountId, displayId, LIVE]
  );
  return toRun(rows[0]) || null;
}

// Column names become SQL identifiers here (they can't be $-parameters), so they MUST come
// from this hardcoded allow-list — never from anything caller/attacker-influenced. All values
// are still passed as bound $-parameters. Every call site uses these literal keys today; the
// allow-list is defense-in-depth so a future call with a bad key throws instead of injecting.
const RUN_COLUMNS = new Set([
  'status', 'current_node', 'answers', 'retry_count',
  'waiting_since', 'next_action_at', 'last_inbound_message_id', 'last_error',
]);
async function updateRun(query, id, fields) {
  const keys = Object.keys(fields);
  const bad = keys.find((k) => !RUN_COLUMNS.has(k));
  if (bad) throw new Error(`updateRun: illegal column ${bad}`);
  const sets = keys.map((k, i) => `${k} = $${i + 2}`).join(', ');
  const vals = keys.map((k) => (k === 'answers' ? JSON.stringify(fields[k]) : fields[k]));
  await query(`UPDATE drip.journey_runs SET ${sets}, updated_at = now() WHERE id = $1`, [id, ...vals]);
}

async function activeJourneys(query, accountId) {
  const rows = await query(
    `SELECT * FROM drip.journeys WHERE account_id = $1 AND status = 'active'`,
    [accountId]
  );
  return rows;
}

// מתי הטיק יבדוק שוב צומת שממתין לתשובה. בלי זה השורה נשמרת עם next_action_at = NULL,
// והטיק — שסורק רק next_action_at <= now() — לא יגיע אליה לעולם: הריצה ממתינה לנצח,
// והאינדקס uq_journey_runs_live חוסם כל פלואו חדש באותה שיחה. חובה בכל צומת ממתין.
export function followUpDueAt(d) {
  return d.followUp?.afterMinutes ? new Date(Date.now() + d.followUp.afterMinutes * 60000) : null;
}

// ── ביצוע הגרף: מתקדם עד צומת ממתין (שאלה/השהיה) או עד הסוף ──
export async function executeFrom(ctx, run, journey, nodeId) {
  const { query, reads, log = console } = ctx;
  run = toRun(run);
  const client = ctx.client || await ctx.makeClientFor(run.account_id);
  const graph = journey.graph;
  let currentId = nodeId;
  let answers = run.answers || {};
  let guard = 0;
  // צומת שחוזר על עצמו בתוך אותו מעבר = לולאה בלי צומת-המתנה (הודעה→הודעה→חוזר).
  // בלי המעצור הזה הגרף היה שולח עד 50 הודעות ברצף ללקוח — סיכון WABA אמיתי.
  const visited = new Set();

  while (currentId && guard < 50) {
    guard += 1;
    if (visited.has(currentId)) {
      await updateRun(query, run.id, { status: 'failed', last_error: 'לולאה בגרף בלי צומת המתנה — הפלואו נעצר', answers });
      return;
    }
    visited.add(currentId);
    const node = nodeById(graph, currentId);
    if (!node) break;
    const d = node.data || {};
    const contact = await reads.getContact(run.display_id, run.account_id).catch(() => ({}));
    const rctx = { contact, answers };

    try {
      switch (node.type) {
        case 'message': {
          if (d.mediaUrl) await client.sendMedia(run.display_id, { content: renderText(d.text, rctx), mediaUrl: d.mediaUrl });
          else await client.sendText(run.display_id, renderText(d.text, rctx));
          currentId = nextNodeId(graph, currentId);
          break;
        }
        case 'private_reply': {
          // Meta מתירה הודעה פרטית אחת בלבד לכל תגובה, עד 7 ימים ממנה.
          // האכיפה עצמה ב-social_comments (שם ה-Page Token); כאן רק מדווחים ומתקדמים —
          // כישלון לא עוצר את הפלואו, כדי שצמתים כמו תיוג או תשובה פומבית עדיין ירוצו.
          const pm = await client.sendPrivateReply(run.display_id, {
            accountId: run.account_id,
            text: renderText(d.text, rctx),
          });
          if (!pm.ok) console.warn(`[journeys] private_reply failed on conv ${run.display_id}: ${pm.error}`);
          currentId = nextNodeId(graph, currentId);
          break;
        }
        case 'template': {
          // הודעת תבנית WhatsApp — הדרך היחידה לפתוח שיחה מחוץ לחלון ה-24ש.
          // הפרמטרים עוברים דרך renderText, כך ש-{{שם}} וכו' עובדים גם בתבניות.
          const params = (Array.isArray(d.params) ? d.params : []).map((p) => renderText(p, rctx));
          await client.sendTemplate(run.display_id, {
            name: d.name,
            language: d.language || 'he',
            category: d.category || 'MARKETING',
            params,
            ...(d.mediaUrl ? { mediaUrl: d.mediaUrl } : {}),
          });
          // A WhatsApp template may already contain Quick Reply buttons. Waiting on the
          // template itself avoids sending a second, duplicate buttons/question message.
          if (d.waitForReply) {
            await updateRun(query, run.id, {
              status: 'waiting_answer', current_node: currentId, answers,
              retry_count: 0, waiting_since: new Date(), next_action_at: followUpDueAt(d),
            });
            return;
          }
          currentId = nextNodeId(graph, currentId);
          break;
        }
        case 'question': {
          await client.sendText(run.display_id, renderText(d.text, rctx));
          await updateRun(query, run.id, {
            status: 'waiting_answer', current_node: currentId, answers,
            retry_count: 0, waiting_since: new Date(), next_action_at: followUpDueAt(d),
          });
          return;
        }
        case 'buttons': {
          const options = d.options || [];
          if (run._channelType === undefined) {
            run._channelType = await channelTypeFor(query, run.account_id, run.display_id).catch(() => '');
          }
          const channelType = run._channelType || '';
          const prompt = renderText(d.text, rctx);
          if (channelSupportsButtons(channelType) && options.length && options.length <= 10) {
            await client.sendInputSelect(run.display_id, prompt,
              options.map((o) => ({ title: o.title, value: String(o.value ?? o.title) })));
          } else {
            await client.sendText(run.display_id, numberedFallback(prompt, options));
          }
          await updateRun(query, run.id, {
            status: 'waiting_answer', current_node: currentId, answers,
            retry_count: 0, waiting_since: new Date(), next_action_at: followUpDueAt(d),
          });
          return;
        }
        case 'condition': {
          const val = answers[d.field] ?? contact[d.field] ?? (contact.custom_attributes || {})[d.field] ?? '';
          let pass = false;
          if (d.op === 'exists') pass = String(val) !== '';
          else if (d.op === 'contains') pass = String(val).includes(String(d.value ?? ''));
          else pass = String(val).trim() === String(d.value ?? '').trim(); // eq
          currentId = nextNodeId(graph, currentId, pass ? 'yes' : 'no');
          break;
        }
        case 'delay': {
          const ms = ((d.days || 0) * 1440 + (d.hours || 0) * 60 + (d.minutes || 0)) * 60000;
          await updateRun(query, run.id, {
            status: 'waiting_delay', current_node: currentId, answers,
            next_action_at: new Date(Date.now() + Math.max(ms, 60000)),
          });
          return;
        }
        case 'action': {
          if (Array.isArray(d.labels) && d.labels.length) await client.addLabels(run.display_id, d.labels);
          if (d.assigneeId || d.teamId) await client.assignConversation(run.display_id, { assigneeId: d.assigneeId, teamId: d.teamId });
          if (d.status) await client.toggleStatus(run.display_id, d.status);
          // אותו payload מצומצם כמו צומת webhook — לא משדרים החוצה את הגרף המלא ואת פנימי הריצה.
          if (d.webhookUrl) {
            await postWebhook(d.webhookUrl, {
              journey: { id: journey.id, name: journey.name },
              account_id: run.account_id,
              conversation: { display_id: run.display_id },
              contact, answers,
            });
          }
          currentId = nextNodeId(graph, currentId);
          break;
        }
        case 'webhook': {
          const res = await postWebhook(d.url, {
            journey: { id: journey.id, name: journey.name },
            account_id: run.account_id,
            conversation: { display_id: run.display_id },
            contact, answers,
          });
          if (d.saveResponseTo && res != null) answers = { ...answers, [d.saveResponseTo]: res };
          currentId = nextNodeId(graph, currentId);
          break;
        }
        case 'handoff': {
          if (d.message) await client.sendText(run.display_id, renderText(d.message, rctx));
          if (d.assigneeId || d.teamId) await client.assignConversation(run.display_id, { assigneeId: d.assigneeId, teamId: d.teamId });
          await client.toggleStatus(run.display_id, 'open');
          await updateRun(query, run.id, { status: 'done', current_node: currentId, answers, next_action_at: null });
          return;
        }
        default:
          currentId = nextNodeId(graph, currentId);
      }
    } catch (e) {
      log.error?.(`[journeys] node ${node.type}/${currentId} failed on conv ${run.display_id}: ${e.message}`);
      await updateRun(query, run.id, { status: 'failed', last_error: `${node.type}: ${e.message}`, answers });
      return;
    }
  }

  // סוף טבעי בלי handoff — לא משאירים שיחה תקועה ב-pending: פותחים לטיפול אנושי.
  try { await client.toggleStatus(run.display_id, 'open'); } catch { /* לא קריטי */ }
  await updateRun(query, run.id, { status: 'done', current_node: currentId, answers, next_action_at: null });
}

// 🔒 SSRF guard: צומת webhook נשלט ע"י אדמין-החשבון, והמנוע יושב על רשת ה-Docker
// הפנימית (rails, postgres) עם גישה ל-PII. בלי הגנה, אדמין יכול לכוון את ה-fetch לשירות
// פנימי או ל-169.254.169.254 (metadata) ואף לחלץ את התשובה דרך saveResponseTo. לכן:
// רק http/https, והיעד נפתר (DNS) ונבדק שאינו כתובת פרטית/loopback/link-local.
//
// The ranges are the ones IANA sets aside (special-purpose address registries): private, shared,
// loopback, link-local, documentation, benchmarking, relay, multicast, future use. In IPv6 it is
// the other way around: only 2000::/3 is public space, minus the blocks set aside inside it.
const RESERVED = new BlockList();
const PUBLIC_V6 = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) RESERVED.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
  RESERVED.addSubnet(net, bits, 'ipv6');
}
PUBLIC_V6.addSubnet('2000::', 3, 'ipv6');

function isPrivateIp(ip) {
  if (isIP(ip) === 4) return RESERVED.check(ip, 'ipv4');
  if (isIP(ip) !== 6 || ip.includes('%')) return true;    // a zone index belongs to link-local
  return !PUBLIC_V6.check(ip, 'ipv6') || RESERVED.check(ip, 'ipv6');
}

// The ports that fetch() refuses too (the "bad ports" of the Fetch standard): mail, remote
// shells, file sharing, chat. A webhook is an HTTP service.
const SERVICE_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103,
  104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513,
  514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720,
  1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

export async function assertPublicUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { throw new Error('bad webhook url'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('webhook url must be http(s)');
  if (SERVICE_PORTS.has(Number(u.port))) throw new Error('webhook port is not allowed');
  const host = u.hostname.replace(/^\[(.*)\]$/, '$1');     // [::1] → ::1
  if (isIP(host)) {
    if (isPrivateIp(host)) throw new Error('webhook url resolves to a private address');
    return u;
  }
  // hostname → resolve every address and reject if any is private
  const addrs = await dnsLookup(host, { all: true }).catch(() => { throw new Error('webhook host does not resolve'); });
  if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) {
    throw new Error('webhook url resolves to a private address');
  }
  return u;
}

// The connection resolves the name once more, and a name may answer differently every time. So
// the socket gets its addresses from here: what was checked is what it connects to.
function publicLookup(host, opts, done) {
  resolveHost(host, { ...opts, all: true }, (err, addrs) => {
    if (err) return done(err);
    if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) {
      return done(new Error('webhook url resolves to a private address'));
    }
    return opts.all ? done(null, addrs) : done(null, addrs[0].address, addrs[0].family);
  });
}

// קיצוץ: התשובה נשמרת ב-answers (jsonb) — שירות שמחזיר מגה-בייטים לא ינפח את שורת הריצה.
// The rest of a long answer is read and dropped, so it does not fill the memory either.
async function readAnswer(res) {
  const kept = [];
  let bytes = 0;
  for await (const chunk of res) {
    if (bytes < 8192 * 3) kept.push(chunk);       // a character of UTF-16 is at most 3 bytes of UTF-8
    bytes += chunk.length;
  }
  return { status: res.statusCode, text: new TextDecoder().decode(Buffer.concat(kept)).slice(0, 8192) };
}

async function postWebhook(url, payload) {
  const u = await assertPublicUrl(url);
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), 8000);
  try {
    // node:http and not fetch(), which has no way to give the connection its own lookup. A
    // redirect is an answer like any other here: following a 30x to an internal host would
    // re-open SSRF.
    const { status, text } = await new Promise((resolve, reject) => {
      const send = u.protocol === 'https:' ? httpsRequest : httpRequest;
      send(u, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: '*/*', 'User-Agent': 'node' },
        signal: ac.signal,
        agent: false,
        lookup: publicLookup,
      }, (res) => resolve(readAnswer(res)))
        .on('error', reject)
        // An answer that switches protocols ends the connection with no response and no error,
        // and a node that waits forever holds the loop of every account.
        .on('close', () => reject(new Error('webhook closed the connection without an answer')))
        .end(JSON.stringify(payload));
    });
    // The next graph node must run only after the remote system accepted the update. In
    // particular, a confirmation message must not be sent after a failed write.
    if (status < 200 || status > 299) throw new Error(`webhook returned HTTP ${status}`);
    try { return JSON.parse(text); } catch { return text || null; }
  } finally {
    clearTimeout(t);
  }
}

// ── התחלת ריצה ──
// sinceMessageId — מזהה הודעת הטריגר עצמה (נתיבי ה-hook מעבירים אותו). ה-watermark
// מאותחל אליה בדיוק: הטריגר לא ייבלע מחדש כ"תשובה", אבל הודעה שנייה מהירה של הלקוח
// ("היי" ואז "אני צריך X") — שמזהה שלה גבוה יותר — עדיין תיקלט כתשובה לשאלה הראשונה.
// בלי sinceMessageId (הפעלה ידנית) לוקחים את מקסימום ההודעות הקיימות: כל ההיסטוריה
// שקדמה להפעלה אינה תשובה.
export async function startRun(ctx, journey, {
  accountId, displayId, contactId, sinceMessageId, initialAnswers = {},
}) {
  const { query } = ctx;
  const client = ctx.client || await ctx.makeClientFor(accountId);
  const first = startNodeOf(journey.graph);
  if (!first) return null;

  // contact_id חסר בחלק ממבני ה-webhook — משלימים מה-DB כדי שתשובות יישמרו על איש הקשר.
  if (!contactId) {
    const c = await query(
      `SELECT contact_id FROM public.conversations WHERE account_id = $1 AND display_id = $2 LIMIT 1`,
      [accountId, displayId]
    ).catch(() => []);
    contactId = c[0]?.contact_id ? Number(c[0].contact_id) : null;
  }

  let initialWatermark = Number(sinceMessageId) || 0;
  if (!initialWatermark) {
    const wm = await query(
      `SELECT COALESCE(max(m.id), 0) AS mid
         FROM public.messages m JOIN public.conversations c ON c.id = m.conversation_id
        WHERE c.account_id = $1 AND c.display_id = $2 AND m.message_type = 0`,
      [accountId, displayId]
    ).catch(() => [{ mid: 0 }]);
    initialWatermark = Number(wm[0]?.mid || 0);
  }

  let run;
  try {
    const rows = await query(
      `INSERT INTO drip.journey_runs
         (journey_id, account_id, display_id, contact_id, status, current_node,
          last_inbound_message_id, answers)
       VALUES ($1, $2, $3, $4, 'active', $5, $6, $7::jsonb) RETURNING *`,
      [journey.id, accountId, displayId, contactId || null, first, initialWatermark,
        JSON.stringify(initialAnswers || {})]
    );
    run = rows[0];
  } catch (e) {
    if (String(e.message).includes('uq_journey_runs_live')) return null; // כבר יש פלואו חי בשיחה
    throw e;
  }
  // הבוט לוקח בעלות: השיחה עוברת ל-pending (הנציגים רואים שהבוט מטפל).
  try { await client.toggleStatus(displayId, 'pending'); } catch { /* ערוץ בלי סטטוס — ממשיכים */ }
  await executeFrom({ ...ctx, client }, run, journey, first);
  // executeFrom records node failures on the run instead of throwing because normal webhook
  // processing must stay isolated. Return the persisted state so synchronous external intake
  // can distinguish a successfully waiting flow from a failed initial template send.
  const refreshed = await query('SELECT * FROM drip.journey_runs WHERE id = $1 LIMIT 1', [run.id]);
  return toRun(refreshed[0] || run);
}

// ── קליטת הודעה נכנסת לריצה ממתינה ──
export async function feedAnswer(ctx, run, journey, message) {
  const { query, reads } = ctx;
  run = toRun(run);
  const client = ctx.client || await ctx.makeClientFor(run.account_id);
  ctx = { ...ctx, client };
  const text = String(message.content || '').trim();
  const messageId = Number(message.id) || 0;
  if (messageId && messageId <= Number(run.last_inbound_message_id || 0)) return; // דדופ

  const graph = journey.graph;
  const node = nodeById(graph, run.current_node);
  if (!node) return;
  const d = node.data || {};
  // The real-time webhook and the 60s reconciliation scan can observe the same inbound row.
  // Claim the waiting run before any contact write, Make webhook, or confirmation send. Only
  // one caller can move waiting_answer → active for this message; every concurrent copy exits.
  const claimed = (await query(
    `UPDATE drip.journey_runs
        SET status = 'active',
            last_inbound_message_id = CASE WHEN $2 > 0 THEN $2 ELSE last_inbound_message_id END,
            updated_at = now()
      WHERE id = $1::uuid AND status = 'waiting_answer'
        AND ($2 = 0 OR last_inbound_message_id < $2)
      RETURNING *`,
    [run.id, messageId]
  ))[0];
  if (!claimed) return;
  run = toRun(claimed);
  let answers = run.answers || {};

  // מילת עצירה (הסר וכו') — הפלואו נעצר; ההסרה החשבונית מטופלת ב-compliance הרגיל.
  if (isOptOut(text)) {
    await updateRun(query, run.id, { status: 'stopped', last_inbound_message_id: messageId, answers });
    return;
  }

  // הודעה נכנסת בלי טקסט = קובץ, תמונה, הודעה קולית, סטיקר או מיקום: Chatwoot מוסר אותה
  // עם content ריק. זו לעולם לא תשובה תקפה לשאלה או לכפתור, אבל היא כן אדם חי שמנסה לדבר —
  // ולכן מוסרים לנציג בשקט במקום להשיב "לא הצלחתי להבין" לתוך שיחה אנושית שכבר רצה.
  if (!text) {
    try { await client.toggleStatus(run.display_id, 'open'); } catch { /* ערוץ בלי סטטוס */ }
    await updateRun(query, run.id, {
      status: 'done', answers, next_action_at: null, waiting_since: null,
      last_inbound_message_id: messageId, last_error: 'media answer → handoff',
    });
    return;
  }

  let value = null;
  let matchedOption = null;
  if (node.type === 'buttons') {
    const opt = matchOption(d.options || [], text);
    if (!opt) {
      const retries = (run.retry_count || 0) + 1;
      if (retries >= MAX_INVALID_RETRIES) {
        await updateRun(query, run.id, { status: 'stopped', last_error: 'too many invalid answers', last_inbound_message_id: messageId });
        return;
      }
      const contact = await reads.getContact(run.display_id, run.account_id).catch(() => ({}));
      try {
        await client.sendText(run.display_id,
          d.retryMessage || numberedFallback(renderText(d.text, { contact, answers }), d.options || []));
      } finally {
        await updateRun(query, run.id, {
          status: 'waiting_answer', retry_count: retries, last_inbound_message_id: messageId,
        });
      }
      return;
    }
    value = String(opt.value ?? opt.title);
    matchedOption = opt;
  } else { // question, or a template configured to wait for its Quick Reply
    const kind = d.validation || 'text';
    if (!validateAnswer(kind, text)) {
      const retries = (run.retry_count || 0) + 1;
      if (retries >= MAX_INVALID_RETRIES) {
        await updateRun(query, run.id, { status: 'stopped', last_error: 'too many invalid answers', last_inbound_message_id: messageId });
        return;
      }
      try {
        await client.sendText(run.display_id, d.retryMessage || defaultRetryMessage(kind));
      } finally {
        await updateRun(query, run.id, {
          status: 'waiting_answer', retry_count: retries, last_inbound_message_id: messageId,
        });
      }
      return;
    }
    value = text;
  }

  // שמירה: answers בריצה + שדה מותאם באיש הקשר (ברירת מחדל) או בשיחה.
  const key = d.saveTo?.key;
  if (key) {
    answers = { ...answers, [key]: value };
    try {
      if ((d.saveTo?.scope || 'contact') === 'conversation') {
        await client.patchAttrs(run.display_id, { [key]: value });
      } else if (run.contact_id) {
        await client.patchContactAttrs(run.contact_id, { [key]: value });
      } else {
        await client.patchAttrs(run.display_id, { [key]: value });
      }
    } catch (e) {
      console.warn(`[journeys] saving answer '${key}' failed: ${e.message}`);
    }
  }

  await updateRun(query, run.id, {
    status: 'active', answers, retry_count: 0,
    waiting_since: null, next_action_at: null, last_inbound_message_id: messageId,
  });
  // כפתורים עם פיצול פר-אפשרות: אפשרות עם id מנתבת דרך ה-handle שלה (opt:<id>);
  // בלי קשת ייעודית — nextNodeId נופל לקשת ברירת-המחדל (sourceHandle=null), כמו קודם.
  const handle = node.type === 'buttons' && matchedOption?.id != null ? `opt:${matchedOption.id}` : null;
  await executeFrom(ctx, { ...run, answers, last_inbound_message_id: messageId }, journey, nextNodeId(graph, run.current_node, handle));
}

const defaultRetryMessage = (kind) => ({
  number: 'לא זיהיתי מספר — אפשר לכתוב שוב, בספרות?',
  email: 'זו לא נראית כתובת מייל תקינה — אפשר לנסות שוב?',
  phone: 'זה לא נראה מספר טלפון תקין — אפשר לנסות שוב?',
}[kind] || 'לא הצלחתי להבין — אפשר לנסח שוב?');

// ── מילות מפתח: התאמת מילה-שלמה, לא רגישת רישיות ──
export function keywordMatch(keywords, text) {
  const t = String(text || '').toLowerCase();
  return (keywords || []).some((k) => {
    const kw = String(k || '').trim().toLowerCase();
    if (!kw) return false;
    // גבולות מילה ידידותיים לעברית: תחילת/סוף מחרוזת או תו שאינו אות/ספרה
    const esc = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(^|[^\\p{L}\\p{N}])${esc}($|[^\\p{L}\\p{N}])`, 'u').test(t);
  });
}

// ── webhook זמן-אמת מ-Chatwoot ──
export async function handleJourneyHook(ctx, event) {
  const { query, makeClientFor, log = console } = ctx;
  const accountId = Number(event?.account?.id);
  if (!accountId) return;
  const journeys = await activeJourneys(query, accountId);
  if (!journeys.length) return;

  // ⚠️ שני מבני payload שונים (אומת מול WebhookListener של Chatwoot):
  //   message_created      — שדות השיחה מקוננים תחת event.conversation (וב-presenter id=display_id).
  //   conversation_created — שדות השיחה בראש ה-payload עצמו: id=display_id, inbox_id, meta.sender.
  const isConvEvent = event.event === 'conversation_created';
  const conv = isConvEvent ? event : (event.conversation || {});
  const displayId = Number(conv.display_id ?? conv.id);
  if (!displayId) return;
  const inboxId = Number(event.inbox?.id ?? conv.inbox_id) || null;
  const contactId = Number(conv.contact_inbox?.contact_id ?? conv.meta?.sender?.id ?? event.sender?.id) || null;

  const inboxAllowed = (j) => {
    const ids = j.trigger?.inbox_ids || [];
    return !ids.length || (inboxId && ids.map(Number).includes(inboxId));
  };

  // ריצה קודמת (חיה או גמורה) של אותו פלואו על השיחה — טריגר שיחה-חדשה לא חוזר שנית.
  const hasRunOf = async (journeyId) => (await query(
    `SELECT 1 FROM drip.journey_runs
      WHERE account_id = $1 AND display_id = $2 AND journey_id = $3 LIMIT 1`,
    [accountId, displayId, journeyId]
  )).length > 0;

  // "שיחה נכנסת טרייה": עד 3 הודעות נכנסות, אפס הודעות של נציג אנושי — כך פלואו
  // שיחה-חדשה לא קופץ על שיחה שנציג פתח יזום, ולא על שיחה ותיקה.
  // first_inbound_id — הודעת הפתיחה: משמשת כ-watermark בנתיב conversation_created,
  // כך שהודעה שנייה מהירה של הלקוח עדיין נקלטת כתשובה.
  const convState = async () => {
    const r = await query(
      `SELECT count(*) FILTER (WHERE m.message_type = 0 AND m.private IS NOT TRUE) AS inbound,
              count(*) FILTER (WHERE ${HUMAN_OUTGOING_SQL}) AS human_out,
              COALESCE(min(m.id) FILTER (WHERE m.message_type = 0 AND m.private IS NOT TRUE), 0) AS first_inbound_id
         FROM public.messages m JOIN public.conversations c ON c.id = m.conversation_id
        WHERE c.account_id = $1 AND c.display_id = $2`,
      [accountId, displayId]
    );
    return {
      inbound: Number(r[0]?.inbound || 0),
      humanOut: Number(r[0]?.human_out || 0),
      firstInboundId: Number(r[0]?.first_inbound_id || 0),
    };
  };

  // טריגר שיחה-חדשה. minInbound=1 בנתיב conversation_created (אחרת שיחה ריקה שנציג
  // פתח הייתה מפעילה בוט); בנתיב message_created ההודעה הנכנסת כבר קיימת ממילא,
  // והיא עצמה הודעת הטריגר (triggerMessageId).
  const startNewConvJourney = async (minInbound, triggerMessageId = null) => {
    const j = journeys.find((x) => x.trigger?.on_new_conversation && inboxAllowed(x));
    if (!j) return;
    if (await hasRunOf(j.id)) return;
    const { inbound, humanOut, firstInboundId } = await convState();
    if (inbound < minInbound || inbound > 3 || humanOut > 0) return;
    const client = await makeClientFor(accountId);
    await startRun({ ...ctx, client }, j, {
      accountId, displayId, contactId,
      sinceMessageId: triggerMessageId || firstInboundId,
    });
    log.info?.(`[journeys] new-conversation start '${j.name}' on conv ${displayId} (account ${accountId})`);
  };

  if (isConvEvent) {
    // אירוע יצירת-שיחה עלול לרוץ לפני שהודעת הפתיחה נכתבה (מרוץ Sidekiq) — ואז נצא
    // כאן בלי כלום, והנתיב של message_created שמגיע מיד אחריו יתפוס. שני הנתיבים
    // אידמפוטנטיים (hasRunOf + אינדקס ריצה-חיה-יחידה + ה-watermark של startRun).
    await startNewConvJourney(1);
    return;
  }

  if (event.event !== 'message_created') return;

  // הודעה יוצאת של נציג אנושי (לא הבוט שלנו) = השתלטות → הפלואו נעצר ומפנה מקום.
  if (event.message_type === 'outgoing') {
    if (String(event.sender?.type || '').toLowerCase() !== 'agent_bot') {
      const run = await getRun(query, accountId, displayId);
      if (run) await updateRun(query, run.id, { status: 'human_handled' });
    }
    return;
  }
  if (event.message_type !== 'incoming') return;
  if (event.private) return;

  const run = await getRun(query, accountId, displayId);
  if (run) {
    if (run.status !== 'waiting_answer') {
      // הודעה באמצע השהיה/ביצוע — רק מקדמים watermark (הפלואו ממשיך כרגיל)
      const mid = Number(event.id) || 0;
      if (mid > Number(run.last_inbound_message_id || 0)) {
        await updateRun(query, run.id, { last_inbound_message_id: mid });
      }
      return;
    }
    // fallback לריצה שהפלואו שלה כבר לא active (למשל הועבר לטיוטה באמצע) — תחום-חשבון,
    // כמו כל שאילתה אחרת כאן: גם אם run.journey_id ישתבש אי-פעם, לא מריצים גרף של דייר זר.
    const journey = journeys.find((j) => j.id === run.journey_id)
      || (await query(`SELECT * FROM drip.journeys WHERE id = $1 AND account_id = $2`,
        [run.journey_id, accountId]))[0];
    if (!journey) return;
    const client = await makeClientFor(accountId);
    await feedAnswer({ ...ctx, client }, run, journey, { id: event.id, content: event.content });
    return;
  }

  // אין ריצה חיה — טריגר מילת מפתח פותח פלואו גם באמצע שיחה קיימת.
  const j = journeys.find((x) => (x.trigger?.keywords || []).length
    && inboxAllowed(x) && keywordMatch(x.trigger.keywords, event.content));
  if (j) {
    // 🔒 הגבלת-קצב: לקוח חיצוני יכול להקליד את מילת-המפתח שוב ושוב. uq_journey_runs_live מונע
    // ריצה כפולה בו-זמנית, אבל אחרי סיום/עצירה מילה חוזרת הייתה מפעילה שוב ושוב — ספאם, עלות
    // תבניות, וסיכון WABA. חוסמים הפעלה חוזרת של אותו פלואו בשיחה אם כבר הייתה לו ריצה
    // ב-30 הדקות האחרונות (פר-פלואו: מילת מפתח של פלואו אחר עדיין עובדת מיד).
    const recent = await query(
      `SELECT 1 FROM drip.journey_runs
        WHERE account_id = $1 AND display_id = $2 AND journey_id = $3
          AND created_at > now() - interval '30 minutes'
        LIMIT 1`,
      [accountId, displayId, j.id]
    );
    if (recent.length) { log.info?.(`[journeys] keyword rate-limited on conv ${displayId} (account ${accountId})`); return; }
    const client = await makeClientFor(accountId);
    await startRun({ ...ctx, client }, j, {
      accountId, displayId, contactId, sinceMessageId: Number(event.id) || 0,
    });
    log.info?.(`[journeys] keyword-triggered '${j.name}' on conv ${displayId} (account ${accountId})`);
    return;
  }

  // הודעה נכנסת ראשונה בשיחה טרייה — הנתיב האמין של טריגר "שיחה חדשה" (ראו הערת המרוץ למעלה).
  await startNewConvJourney(1, Number(event.id) || 0);
}

// שעות פעילות לפעולות שהבוט יוזם (השהיות/פולואפים): שבת כברירת מחדל (fail-safe,
// כמו הרצפים), שעות שקט אם הוגדרו בפלואו. תשובות ללקוח שכתב עכשיו לא נחסמות —
// זה מענה, לא דיוור; רק ה-tick היוזם ממתין.
// ⭐ ירושה מהחשבון (07.08.2026): פלואו בלי שעות שקט משלו יורש את החלון שהוגדר פעם
// אחת ברמת החשבון, בדיוק כמו רצף (schedule.gateFor). קודם היה כאן מושג זהה בשם
// אחר ("שעות פעילות") ובלי ברירת מחדל — כלומר כל פלואו שלא הוגדר בו במפורש יכול
// היה לשלוח בלילה, וההגדרה שבמסך הציות לא נגעה בו.
function journeyQuietNow(journey, windows, now = new Date(), accountDefaults = null) {
  const q = journey.trigger?.quiet || {};
  const inherited = accountQuietWindow(accountDefaults);
  return isNoSendNow({
    now,
    windows: windows || [],
    skipShabbat: q.skip_shabbat !== false,
    quietStart: q.quiet_start || inherited?.start || undefined,
    quietEnd: q.quiet_end || inherited?.end || undefined,
  });
}

// ── ה-tick: השהיות, פולואפים, וסריקת-גיבוי ──
export async function reconcileJourneys(ctx, accountId) {
  const { query, makeClientFor, config, windows = [], log = console } = ctx;
  const journeys = await activeJourneys(query, accountId);
  if (!journeys.length) {
    // No active flow: remove the account's journeys webhook instead of leaving it behind. A row
    // left from before a hook-secret rotation points at a dead token, and Chatwoot then runs a
    // WebhookJob that fails with 404 on every event of the account (migration 056).
    if (config.journeyHookBase && config.journeyHookSecret) {
      await query(`SELECT drip.drop_journey_webhook($1)`, [accountId])
        .catch((e) => log.warn?.(`[journeys] drop webhook failed: ${e.message}`));
    }
    return;
  }
  const byId = Object.fromEntries(journeys.map((j) => [j.id, j]));

  // שעות השקט של החשבון — ברירת המחדל שכל פלואו יורש כשלא הוגדר לו חלון משלו.
  // שאילתה אחת לטיק; אם אין שורת ציות, אין ירושה וההתנהגות כשהייתה.
  const accountQuiet = (await query(
    'SELECT quiet_start_hour, quiet_end_hour FROM drip.compliance WHERE account_id = $1', [accountId]
  ).catch(() => []))[0] || null;

  // רישום ה-webhook (אידמפוטנטי; הנתיב נושא סוד ספציפי-לחשבון, לא סוד גלובלי)
  if (config.journeyHookBase && config.journeyHookSecret) {
    const url = `${config.journeyHookBase.replace(/\/+$/, '')}/drip-api/journey-hook/${perAccountHookToken(config.journeyHookSecret, accountId)}`;
    await query(`SELECT drip.ensure_journey_webhook($1, $2)`, [accountId, url])
      .catch((e) => log.warn?.(`[journeys] ensure webhook failed: ${e.message}`));
  }

  const due = (await query(
    `SELECT * FROM drip.journey_runs
      WHERE account_id = $1 AND status IN ('waiting_delay', 'waiting_answer')
        AND next_action_at IS NOT NULL AND next_action_at <= now()
      ORDER BY next_action_at ASC LIMIT 50`,
    [accountId]
  )).map(toRun);

  for (const run of due) {
    const journey = byId[run.journey_id];
    if (!journey) continue;
    // בשעות שקט/שבת הריצה נשארת due — תעובד בטיק הראשון אחרי סוף החלון.
    // ponytail: אין פיזור-jitter ביציאה מהחלון; בנפחים שיחתיים זה זניח.
    if (journeyQuietNow(journey, windows, new Date(), accountQuiet)) continue;
    const client = await makeClientFor(accountId);
    const ctx2 = { ...ctx, client };

    if (run.status === 'waiting_delay') {
      await updateRun(query, run.id, { status: 'active', next_action_at: null });
      await executeFrom(ctx2, run, journey, nextNodeId(journey.graph, run.current_node));
      continue;
    }

    // waiting_answer שהבשיל = אין מענה → פולואפ או ויתור
    const node = nodeById(journey.graph, run.current_node);
    const fu = node?.data?.followUp || {};
    const maxRetries = Number(fu.maxRetries ?? 1);
    if ((run.retry_count || 0) < maxRetries && fu.message) {
      const contact = await ctx.reads.getContact(run.display_id, accountId).catch(() => ({}));
      await client.sendText(run.display_id, renderText(fu.message, { contact, answers: run.answers || {} }));
      await updateRun(query, run.id, {
        retry_count: (run.retry_count || 0) + 1,
        next_action_at: new Date(Date.now() + (fu.afterMinutes || 30) * 60000),
      });
      continue;
    }
    // ויתור
    const onGiveUp = fu.onGiveUp || 'continue';
    if (onGiveUp === 'stop') {
      await updateRun(query, run.id, { status: 'stopped', next_action_at: null, last_error: 'no answer' });
    } else if (onGiveUp === 'handoff') {
      try { await client.toggleStatus(run.display_id, 'open'); } catch { /* ערוץ בלי סטטוס */ }
      await updateRun(query, run.id, { status: 'done', next_action_at: null, last_error: 'no answer → handoff' });
    } else {
      await updateRun(query, run.id, { status: 'active', next_action_at: null });
      await executeFrom(ctx2, run, journey, nextNodeId(journey.graph, run.current_node));
    }
  }

  // סריקת-גיבוי: תשובות שה-webhook פספס (למשל היה למטה) — watermark על מזהה ההודעה.
  const waiting = (await query(
    `SELECT * FROM drip.journey_runs WHERE account_id = $1 AND status = 'waiting_answer' LIMIT 200`,
    [accountId]
  )).map(toRun);
  for (const run of waiting) {
    const rows = await query(
      `SELECT m.id, m.content
         FROM public.messages m
         JOIN public.conversations c ON c.id = m.conversation_id
        WHERE c.account_id = $1 AND c.display_id = $2
          AND m.message_type = 0 AND m.private IS NOT TRUE AND m.id > $3
        ORDER BY m.id ASC LIMIT 1`,
      [accountId, run.display_id, Number(run.last_inbound_message_id || 0)]
    );
    if (!rows.length) continue;
    const journey = byId[run.journey_id];
    if (!journey) continue;
    const client = await makeClientFor(accountId);
    await feedAnswer({ ...ctx, client }, run, journey, rows[0]);
  }
}

// ── פעולות ה-UI (jrn_*) ──
export async function handleJourneysAction(ctx, action, payload, accountId) {
  const { query, makeClientFor } = ctx;
  switch (action) {
    case 'jrn_list':
      return (await query(`SELECT drip.list_journeys($1) AS j`, [accountId]))[0].j;
    case 'jrn_get': {
      // account-scoped in SQL (defense in depth) — not fetch-then-check in JS.
      const rows = await query(
        `SELECT drip._journey_json($1::uuid, $2) AS j`, [String(payload.id), accountId]
      );
      const j = rows[0]?.j;
      if (!j) throw new Error('הפלואו לא נמצא');
      return j;
    }
    case 'jrn_save':
      return (await query(`SELECT drip.save_journey($1::jsonb) AS j`,
        [JSON.stringify({ ...payload, account_id: accountId })]))[0].j;
    case 'jrn_delete':
      return { deleted: (await query(`SELECT drip.delete_journey($1, $2::uuid) AS ok`,
        [accountId, String(payload.id)]))[0].ok };
    case 'jrn_set_status': {
      // הגנת-שרת בנוסף לוולידציית העורך: פלואו בלי צומת ראשון מחובר לא יעבור ל-active —
      // הוא היה "רץ" ומיד מסתיים על כל שיחה, בשקט.
      if (String(payload.status) === 'active') {
        const rows = await query(
          `SELECT graph FROM drip.journeys WHERE id = $1::uuid AND account_id = $2`,
          [String(payload.id), accountId]
        );
        if (!rows.length) throw new Error('הפלואו לא נמצא');
        if (!startNodeOf(rows[0].graph)) throw new Error('אי אפשר להפעיל — הטריגר לא מחובר לצומת ראשון');
      }
      return (await query(`SELECT drip.set_journey_status($1, $2::uuid, $3) AS j`,
        [accountId, String(payload.id), String(payload.status)]))[0].j;
    }
    case 'jrn_meta': {
      // רשימת תיבות לעורך (agents/teams/labels נטענים בדפדפן עם ה-session — לבוט אין גישה)
      const inboxes = await query(
        `SELECT id, name, channel_type FROM public.inboxes WHERE account_id = $1 ORDER BY id`,
        [accountId]
      );
      return { inboxes };
    }
    case 'jrn_runs':
      return await query(
        `SELECT id, display_id, status, current_node, answers, retry_count,
                waiting_since, next_action_at, last_error, created_at, updated_at
           FROM drip.journey_runs
          WHERE account_id = $1 AND journey_id = $2::uuid
          ORDER BY updated_at DESC LIMIT 100`,
        [accountId, String(payload.id)]
      );
    case 'jrn_launch': {
      const rows = await query(
        `SELECT * FROM drip.journeys WHERE id = $1::uuid AND account_id = $2`,
        [String(payload.id), accountId]
      );
      const journey = rows[0];
      if (!journey) throw new Error('הפלואו לא נמצא');
      if (journey.trigger?.manual === false) throw new Error('הפלואו לא זמין להפעלה ידנית');
      if (!startNodeOf(journey.graph)) throw new Error('לפלואו אין צומת ראשון מחובר לטריגר');
      const displayId = Number(payload.display_id);
      // 🔒 כשהחשבון מגביל נציגים לשיחות שלהם, נציג לא-אדמין רשאי להזניק פלואו רק על שיחה
      // שמשויכת אליו — אחרת הוא יכול לנחש display_id ולהפעיל בוט על שיחה שהוא כלל לא רואה.
      const actor = payload.__actor || {};
      let contactId = Number(payload.contact_id) || null;
      const c = await query(
        `SELECT c.contact_id, c.assignee_id,
                (a.settings->>'restrict_agents_to_assigned' IN ('true','1')) AS restricted
           FROM public.conversations c JOIN public.accounts a ON a.id = c.account_id
          WHERE c.account_id = $1 AND c.display_id = $2 LIMIT 1`,
        [accountId, displayId]
      );
      const conv = c[0];
      if (conv?.restricted && !actor.isAdmin && actor.uid && Number(conv.assignee_id) !== Number(actor.uid)) {
        throw new Error('אפשר להזניק פלואו רק על שיחה שמשויכת אליך');
      }
      if (!contactId) contactId = conv?.contact_id ? Number(conv.contact_id) : null;
      const client = await makeClientFor(accountId);
      const run = await startRun({ ...ctx, client }, journey, { accountId, displayId, contactId });
      if (!run) throw new Error('פלואו אחר כבר פעיל בשיחה הזו');
      return { started: true, run_id: run.id };
    }
    case 'jrn_stop_run': {
      const rows = await query(
        `UPDATE drip.journey_runs SET status = 'stopped', updated_at = now()
          WHERE account_id = $1 AND id = $2::uuid AND status = ANY($3) RETURNING id`,
        [accountId, String(payload.run_id), LIVE]
      );
      return { stopped: rows.length > 0 };
    }
    default:
      throw new Error(`unknown journeys action ${action}`);
  }
}

/**
 * בונה ctx אחיד לכל שערי הכניסה. makeClient/makeDbReads מוזרקים (לא מיובאים) —
 * journeys.js נשאר בלי תלות מודולים, והבדיקות מזריקות מימושים מזויפים בקלות.
 */
export function makeJourneysCtx({ query, makeClient, makeDbReads, config = {} }) {
  const reads = makeDbReads(query);
  const makeClientFor = async (accountId) => {
    const rows = await query(
      `SELECT chatwoot_token, base_url FROM drip.account_tokens WHERE account_id = $1`,
      [accountId]
    );
    const a = rows[0];
    if (!a) throw new Error('החשבון עדיין לא מחובר למנוע — נסו שוב בעוד רגע');
    return makeClient({
      baseUrl: a.base_url || config.chatwootBaseUrl || process.env.CHATWOOT_BASE_URL,
      token: a.chatwoot_token,
      accountId,
      reads,
      query,
    });
  };
  return { query, reads, makeClientFor, config };
}
