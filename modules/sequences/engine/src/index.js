import { loadConfig } from './config.js';
import { createApp } from './api.js';
import { getPool, query } from './db.js';
import { startLoop } from './loop.js';
import { runMigrations } from './migrate.js';
import { reconcileAccount } from './reconcile.js';
import { runDueResends } from './campaignResend.js';
import { makeAccountClient } from './store.js';
import { refreshHealth, fetchNumberHealth } from './meta.js';
import { notifyNewLeads } from './notify.js';
import { watchNumberQuality } from './qualityWatch.js';
import { makeClient } from './chatwoot.js';
import { makeDbReads } from './reads.js';
import { pollTemplateStatuses } from './templates.js';
import { maybeCreateReplacements, adoptApprovedReplacements } from './replace.js';
import { reconcileJourneys } from './journeys.js';
import { tickPresence } from './presence.js';
import { fetchHebcal, refreshCalendar, loadWindows } from './calendar.js';
import * as compliance from './compliance.js';

const config = loadConfig();
const sequencesEnabled = config.enabledModules.includes('sequences');
const dataFeaturesEnabled = sequencesEnabled || config.enabledModules.includes('enhancements');
const pool = dataFeaturesEnabled ? getPool(config) : null;

// ── Run migrations on startup (with DB-ready retry) ───────────────────────
// The engine can start before Postgres is accepting connections — e.g. a full-stack reboot,
// now that docker-compose.addons.yml intentionally carries no `depends_on: postgres` (that
// hardcoded name broke non-standard DB service names). Retry the first DB contact so a cold
// start settles on its own instead of crash-looping the container into the same race.
// runMigrations is idempotent (CREATE ... IF NOT EXISTS + tracked versions), so re-entry is
// safe. restart: unless-stopped remains the backstop if the DB never comes up.
async function withDbRetry(fn, tries = 30, delayMs = 2000) {
  for (let i = 1; ; i++) {
    try { return await fn(); }
    catch (e) {
      if (i >= tries) throw e;
      console.warn(`[drip] DB not ready (${i}/${tries}): ${e.message} — retrying in ${delayMs}ms`);
      await new Promise(r => setTimeout(r, delayMs));
    }
  }
}
if (dataFeaturesEnabled) {
  await withDbRetry(async () => {
    const { pendingOwnerMigrations } = await runMigrations(pool, config.enabledModules);
    if (pendingOwnerMigrations.length) {
      throw new Error(`owner migrations pending: ${pendingOwnerMigrations.join(', ')}`);
    }
  });
}

// ── Shabbat/yom-tov calendar (self-refreshing from Hebcal, Jerusalem) ─────
// Held in memory; refreshed at most once/day. A failed refresh keeps the
// existing windows (and schedule.js fails closed if none are fresh).
let windows = [];
let lastCalRefresh = 0;
async function refreshCalendarIfDue(now) {
  if (now.getTime() - lastCalRefresh < 24 * 3600 * 1000) return;
  try {
    const { fetched } = await refreshCalendar(pool, fetchHebcal, now);
    windows = await loadWindows(pool);
    lastCalRefresh = now.getTime();   // only on success → a failure retries next tick
    if (fetched) console.log(`[drip] calendar refreshed: ${windows.length} no-send windows`);
  } catch (e) {
    console.error('[drip] calendar refresh failed (keeping existing):', e.message);
  }
}
if (sequencesEnabled) {
  await refreshCalendarIfDue(new Date());
  if (!windows.length) { try { windows = await loadWindows(pool); } catch { /* empty on first boot */ } }
}

// ── Start HTTP server ─────────────────────────────────────────────────────
// Listen on 0.0.0.0 INSIDE the container so the docker port mapping reaches it.
// Host-side exposure is limited to 127.0.0.1 by the override's port mapping
// ("127.0.0.1:3100:3100") — so the engine is still loopback-only from the host.
const server = createApp({ ...config, pool }).listen(config.port, '0.0.0.0', () =>
  console.log(`drip-engine listening on :${config.port}`)
);

// ── Reconcile loop ────────────────────────────────────────────────────────
// Runs every config.reconcileIntervalMs, iterates all registered accounts,
// ensures Chatwoot custom attributes exist, then runs the drip reconciler.
async function tick() {
  const now = new Date();
  await refreshCalendarIfDue(now);

  // ── Phase −1: AUTO-ONBOARD ────────────────────────────────────────────────
  // A drip account used to have to be registered in drip.account_tokens BY HAND. Miss that
  // step and the account is simply not in this loop: the sequence is built, the leads are
  // enrolled, the switches are on — and nothing ever sends, with no error anywhere. Silent,
  // and indistinguishable from "no leads are due".
  //
  // So the loop no longer asks "who is registered?" but "who has a sequence?". An account
  // that has one and lacks a token onboards itself on the next tick: drip.ensure_account_bot
  // (SECURITY DEFINER — the engine holds no write grant on access_tokens) creates its
  // AgentBot, mints the token, and registers it. Idempotent; the token never comes back here.
  // גם חשבון שיש לו רק פלואו (journey) בלי רצף צריך בוט וטוקן — אותה הצטרפות עצמית.
  //
  // ⚠️ וגם חשבון שיש לו רק קמפיין וואטסאפ ואף רצף (10.8.26). דוח הקמפיינים הוא קריאה
  // בלבד ולכן עבד בלי טוקן, אבל "שליחה מחדש לנכשלים" שולחת בפועל — והיא נכשלה שם תמיד
  // ב-"החשבון עדיין לא מחובר למנוע", בלי שום דרך למשתמש לדעת למה. הטוקן הוא ברמת חשבון
  // ואינו תלוי ברצף, אז ההצטרפות העצמית חלה על כל מי שהמנוע אמור לשלוח בשמו.
  const unregistered = await query(
    `SELECT account_id FROM (
       SELECT DISTINCT s.account_id FROM drip.sequences s
       UNION
       SELECT DISTINCT j.account_id FROM drip.journeys j
       UNION
       SELECT DISTINCT c.account_id FROM public.campaigns c
         JOIN public.inboxes i ON i.id = c.inbox_id AND i.channel_type = 'Channel::Whatsapp'
     ) x
      WHERE NOT EXISTS (SELECT 1 FROM drip.account_tokens t WHERE t.account_id = x.account_id)`
  );
  for (const u of unregistered) {
    try {
      const [{ created }] = await query('SELECT drip.ensure_account_bot($1) AS created', [u.account_id]);
      if (created) console.log(`[drip] חשבון ${u.account_id} חובר אוטומטית למנוע`);
    } catch (e) {
      // Loud on purpose: this is the difference between "works" and "silently does nothing".
      console.error(`[drip] auto-onboard acct ${u.account_id} FAILED:`, e.message);
      try {
        await compliance.raiseAlert(
          pool, u.account_id, 'error', 'auto_onboard_failed',
          `החשבון לא חובר למנוע אוטומטית (${e.message}). הרצפים בו לא ישלחו כלום עד שזה ייפתר.`,
          { error: e.message }
        );
      } catch { /* alert is best-effort */ }
    }
  }

  const accts = await query(
    'SELECT account_id, chatwoot_token, base_url FROM drip.account_tokens'
  );
  // DB-backed reads injected into every client — the per-account AgentBot token can WRITE
  // (open conversation, send, set conv attrs) but can't READ inboxes/contacts/messages.
  const reads = makeDbReads(query);
  for (const a of accts) {
    const client = makeClient({
      baseUrl: a.base_url || config.chatwootBaseUrl,
      token: a.chatwoot_token,
      accountId: a.account_id,
      reads,
      query,          // sendMmLite writes the message row itself (Chatwoot has no MM Lite path)
    });
    try {
      // ── Phase 0: inbound scan ────────────────────────────────────────────────
      // Detects opt-out requests ("הסר") and records engagement, WITHOUT a webhook: the
      // engine already reads Chatwoot's Postgres and already wakes every 60s, so an
      // incremental scan on a message-id watermark gives the same answer within a minute
      // — and needs zero per-client setup. For a product sold to many clients that is the
      // difference between "works" and "needs an install step".
      //
      // Runs BEFORE the reconciler on purpose: someone who wrote "הסר" a minute ago must
      // be suppressed before this tick can send to them.
      try {
        const { optOuts } = await compliance.scanInbound(pool, a.account_id, now);
        if (optOuts) console.log(`[drip] acct ${a.account_id}: ${optOuts} opt-out(s) suppressed`);
        await compliance.reconcileEngagement(pool, a.account_id, now);
      } catch (e) {
        console.error(`[drip] inbound scan acct ${a.account_id} (non-fatal):`, e.message);
      }

      // ── איזה מספר וואטסאפ ─────────────────────────────────────────────────
      // חשבון עם כמה מספרים ובלי בחירה: לא מנחשים. שליחה מהמספר הלא נכון היא טעות
      // שהלקוח רואה ואי אפשר לבטל — עדיף לעצור ולצעוק.
      const inbox = await reads.resolveInbox(a.account_id);
      if (inbox.ambiguous) {
        // מתריעים רק למי שבאמת יש לו רצף. חשבון עם כמה מספרים ובלי רצפים עדיין לא צריך
        // להחליט כלום — התראה שם היא זאב-זאב, והיא מרעישה דווקא את מי שאין לו בעיה.
        const [{ n }] = await query(
          'SELECT count(*)::int AS n FROM drip.sequences WHERE account_id = $1', [a.account_id]
        );
        if (n > 0) {
          await compliance.raiseAlert(
            pool, a.account_id, 'error', 'whatsapp_inbox_not_chosen',
            `לחשבון יש ${inbox.count} מספרי וואטסאפ ולא נבחר מספר לרצפים. ` +
            `שום הודעה לא תישלח עד שתבחר — בהגדרות ← מספר הוואטסאפ.`,
            { count: inbox.count }
          );
          console.error(`[drip] acct ${a.account_id}: ${inbox.count} WhatsApp inboxes, none chosen — skipping`);
        }
        continue;   // בשום מקרה לא מנחשים ממי לשלוח
      }

      // Live tier + quality rating from Meta (cached ~30m). Fails safe: a Graph outage can
      // only keep the last known cap, never raise it. A RED quality rating halts the account.
      const { cap: tierCap } = await refreshHealth(pool, reads, a.account_id, now, { compliance });

      // החלפת-תבנית אוטומטית בריאה (replace.js): אימוץ עותקים שמטא אישרה, ואז
      // יצירה לתבניות שחצו את סף השחיקה. אחרי refreshHealth בכוונה — האימוץ קורא
      // את template_health הטרי. Fail-open: תקלה כאן לא עוצרת את הטיק.
      try {
        await adoptApprovedReplacements(pool, a.account_id, now);
        await maybeCreateReplacements(pool, reads, a.account_id, now);
      } catch (e) {
        console.error(`[tpl-replace] acct ${a.account_id} (non-fatal):`, e.message);
      }

      // בלם המסירה: מה ש-refreshHealth (דירוג מטא) לא רואה בנפחים נמוכים — צניחת
      // מסירה *בפועל* על תבניות נקיות. עוצר את החשבון לפני שהנזק מתרחב. מובנה ורב-דיירי,
      // חל על כל חשבון אוטומטית (מחליף את הסקריפט החיצוני drip-brake.sh). Fail-open: כשל
      // בבדיקה עצמה לא מונע שליחה — halt_on_red ו-template_burned עדיין מגנים.
      try {
        const floor = await compliance.checkDeliveryFloor(pool, a.account_id);
        if (floor?.halted) {
          console.error(`[drip] acct ${a.account_id}: delivery floor breached (${floor.rate}% on ${floor.n}) — HALTED`);
        }
      } catch (e) {
        console.error(`[drip] delivery floor check acct ${a.account_id} (non-fatal):`, e.message);
      }

      // Attribute definitions are provisioned once at onboarding (the AgentBot token can't
      // manage them), so the per-tick ensureAttributes call is gone — reconcile only.
      await reconcileAccount(pool, client, a.account_id, now, windows, {
        tierCap,
        inboxId: inbox.inboxId,
        intervalMs: config.reconcileIntervalMs,
        spreadWindowMs: config.spreadWindowMs,
        maxSendsPerTick: config.maxSendsPerTick,
        mmLiteExperiment: config.mmLiteExperiment,
        freeformInSession: config.freeformInSession,
      });

      // ── Phase 3: התראה על כל ליד חדש שנסגר ────────────────────────────────────
      // רץ אחרי ה-reconcile כי הוא זה שקרא ממטא את סטטוס המסירה. עטוף לגמרי: התראה
      // שנופלת לא תעצור שליחה — היא תישלח שוב בטיק הבא (alerted_at נחתם רק אחרי 2xx).
      try {
        const n = await notifyNewLeads(pool, a.account_id, { webhookUrl: config.notifyWebhookUrl });
        if (n) console.log(`[drip] acct ${a.account_id}: ${n} התראות ליד נשלחו`);
      } catch (e) {
        console.error(`[drip] notify acct ${a.account_id} (non-fatal):`, e.message);
      }
    } catch (e) {
      console.error(`[drip] reconcile acct ${a.account_id}:`, e.message);
      // חשבון עם רצף ובלי ערוץ וואטסאפ נכשל כאן בשקט, בלוג בלבד. זו בדיוק אותה משפחה
      // של תקלות "נראה שהכל מוגדר ושום דבר לא נשלח" — ולכן היא עולה להתראה בדשבורד.
      if (/no WhatsApp channel creds/i.test(e.message)) {
        try {
          await compliance.raiseAlert(
            pool, a.account_id, 'error', 'no_whatsapp_channel',
            'לחשבון יש רצף אבל אין ערוץ וואטסאפ מחובר (phone_number_id / api_key). שום הודעה לא תישלח.'
          );
        } catch { /* alert is best-effort */ }
      }
    }

    // ── בונה פלואו: השהיות שהבשילו, פולואפים, וסריקת-גיבוי ─────────────────────
    // מחוץ ל-try של הרצפים בכוונה: חשבון שנופל על "אין ערוץ וואטסאפ" (רצפים) עדיין
    // מריץ את הפלואו שלו — אלה שני פיצ'רים נפרדים שחולקים רק את הבוט.
    try {
      await reconcileJourneys(
        { query, reads, makeClientFor: async () => client, config, windows },
        a.account_id
      );
    } catch (e) {
      console.error(`[drip] journeys acct ${a.account_id} (non-fatal):`, e.message);
    }
  }

  // Template Studio: refresh pending template statuses (read-only; see templates.js)
  try { await pollTemplateStatuses(); } catch (e) { console.error('[tpl] poll error:', e.message); }

  // שליחות מחדש שתוזמנו לשעה שכבר הגיעה (מיגרציה 049). מחוץ ללולאת החשבונות בכוונה:
  // התור הוא רב-חשבוני, והנכשלים נקבעים בזמן ההרצה. Fail-open — שורה שנופלת נרשמת
  // בטבלה ולא מפילה את הטיק.
  try {
    const { started } = await runDueResends({ query, makeClientFor: makeAccountClient });
    if (started) console.log(`[drip] ${started} scheduled campaign resend(s) started`);
  } catch (e) {
    console.error('[drip] scheduled resend sweep failed:', e.message);
  }
}

// ⚠️ נעילת ריצה כפולה — ראה loop.js. טיק אחד יכול להימשך יותר מהמרווח (חשבון רב, או
// קריאה שתקועה מול מטא), ובלי הנעילה טיק חדש נערם מעליו: כל אחד תופס חיבורים מבריכה
// של 5, עד שגם הפאנל מפסיק להגיב.
const idleLoop = { isRunning: () => false };
// A round that hangs (a database connection that died without a word is enough) holds the loop for ever:
// nothing is sent any more, and the health route still answers. A new process is the cure, and Docker
// starts one (`restart: unless-stopped`). It is also what an operator can see.
const dripLoop = sequencesEnabled
  ? startLoop(config.reconcileIntervalMs, '[drip]', tick, {
    stuckMs: config.stuckLoopMs,
    onStuck: () => {
      console.error(`[drip] one round of the send loop is still running after ${Math.round(config.stuckLoopMs / 1000)}s`);
      shutdown('stuck send loop');
    },
  })
  : idleLoop;

// ── תצפית על דירוג האיכות של כל המספרים ──────────────────────────────────
// כל שעה, ומיד בעלייה. סורק גם מספרים שהמנוע לא שולח מהם — שם בדיוק התגלה מספר
// ב-RED שאיש לא ידע עליו. אין נעילה כי הסבב קצר וההפרש בין ריצות ענק.
const QUALITY_WATCH_MS = Number(process.env.QUALITY_WATCH_MS || 3600000);
const runQualityWatch = () =>
  watchNumberQuality(pool, { fetchNumberHealthFn: fetchNumberHealth, webhookUrl: config.notifyWebhookUrl })
    .then(({ checked, alerts }) => {
      if (alerts) console.log(`[quality-watch] ${checked} numbers checked, ${alerts} alert(s) sent`);
    })
    .catch((e) => console.error('[quality-watch] sweep failed:', e.message));
if (sequencesEnabled) {
  runQualityWatch();
  setInterval(runQualityWatch, QUALITY_WATCH_MS);
}

// ── כיבוי מסודר ───────────────────────────────────────────────────────────
// docker stop / פריסה מחדש שולחים SIGTERM, ו-Node יוצא מיד. בלי זה אפשר להיקטע
// בדיוק בין "ההודעה נשלחה" לבין "השלב התקדם" — הלקוח מקבל, המערכת לא יודעת.
// ממתינים לטיק שבאוויר, ואם הוא לא מסיים בזמן — יוצאים בכל זאת (דוקר הורג ב-10ש').
let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[drip] ${signal} — finishing in-flight work before exit`);
  const hardExit = setTimeout(() => {
    console.error('[drip] shutdown timed out — exiting anyway');
    process.exit(1);
  }, 8000);
  hardExit.unref();
  try {
    server.close();
    const deadline = Date.now() + 7000;
    while (dripLoop.isRunning() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    if (pool) await pool.end().catch(() => {});
  } finally {
    clearTimeout(hardExit);
    process.exit(0);
  }
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// דחייה שלא נתפסה מפילה את התהליך ב-Node מודרני, וההסבר נעלם איתו: דוקר מרים מחדש
// ומה שנשאר בלוג הוא קונטיינר שקם, בלי סיבה. הלולאות כאן כבר עטופות (loop.js) ושתי
// המשימות ברקע מסתיימות ב-catch, אז זה נתיב שלא אמור להיפתח — ובדיוק לכן, אם הוא
// נפתח, השורה הזאת היא הדבר היחיד שיסביר למה. יוצאים בכוונה: מצב לא ידוע אחרי חריגה
// שלא טופלה מסוכן יותר מהפסקה קצרה שדוקר מתקן לבד.
process.on('unhandledRejection', (reason) => {
  console.error('[drip] unhandled rejection — exiting:', reason instanceof Error ? reason.stack : reason);
  shutdown('unhandledRejection');
});
process.on('uncaughtException', (err) => {
  console.error('[drip] uncaught exception — exiting:', err && err.stack ? err.stack : err);
  shutdown('uncaughtException');
});

// ── Presence loop — "נקרא"/"מקליד" ─────────────────────────────────────────
// לולאה נפרדת ומהירה מה-reconcile: ✓✓ שמופיע דקה אחרי ההודעה מרגיש מוזר.
// ההשהיה האנושית שבהגדרות נוספת על זה. ראה presence.js על למה משיכה ולא webhook
// (SafeFetch חוסם יעדים פנימיים).
// 06.08.2026: 5000 → 2000. הסריקה מוסיפה 0-5ש' לפני שההשהיות בכלל מתחילות, ולכן
// ה"מקליד" נדלק עד 14ש' אחרי ההודעה — אחרי שהבוט כבר ענה (נמדד: 3 שניות גלוי).
// שאילתת id > cursor על מפתח ראשי, אז 2ש' לא עולים כלום.
// ⚠️ אותה נעילת ריצה כפולה של לולאת השליחה, וכאן היא קריטית פי שלושים: המרווח הוא
// 2 שניות, וסבב שמחכה ל-connect בבריכה תפוסה חי כ-40 שניות (10ש' לכל שאילתה) —
// כלומר עד 20 סבבים במקביל שכולם עומדים בתור לאותה בריכה. ראה loop.js.
const PRESENCE_INTERVAL_MS = Number(process.env.PRESENCE_INTERVAL_MS || 2000);
if (sequencesEnabled) {
  startLoop(PRESENCE_INTERVAL_MS, '[presence]',
    () => tickPresence({ query, log: (m) => console.log(m) }));
}
