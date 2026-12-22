import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { handleAction, initStore } from './store.js';
import { authGate } from './auth.js';
import { query, getPool } from './db.js';
import { getCampaignDetail } from './campaigns.js';
import { buildRows, filterRows, parseFilter, toCsv, csvFileName } from './campaignCsv.js';
import { validateWhatsAppMedia, extForMime } from './media.js';
import { uploadExampleMedia, hasTemplateAccess } from './templates.js';
import { handleJourneyHook, makeJourneysCtx, perAccountHookToken } from './journeys.js';
import {
  handleJourneyIntake, perAccountIntakeToken, validIntakeAuthorization,
} from './journeyIntake.js';
import { makeClient } from './chatwoot.js';
import { makeDbReads } from './reads.js';
import { answerError, guarded, queryId, sameSecret } from './guards.js';
import { bytesOf, incomingDir, receiveUpload } from './upload.js';

/**
 * createApp(config) — express app factory.
 *
 * Routes:
 *   GET  /drip-api/health          → { ok: true }
 *   POST /drip-api?account_id=N    → { ok: true, data: <result> } | { ok: false, error: '...' }
 *   *    /                         → static webapp (config.webappDist), registered last
 *
 * account_id is always taken from the query string.
 * Body: { action: string, payload?: object }
 *
 * Wire format: api.js wraps store.js results in { ok, data } to match
 * sequencesApi.js expectations (call() returns json.data).
 *
 * Action → data mapping:
 *   list              → data = sequences array      (store.sequences)
 *   save              → data = sequence object      (store.sequence)
 *   delete            → data = null                 (store.data)
 *   enrollments       → data = enrollments array    (store.data)
 *   enrollment_status → data = object|null          (store.data)
 *   templates         → data = templates array      (store.data)
 */

/**
 * buildIdFromHtml(html) → the 14-digit build id of the served bundle, or '' if none.
 * Vite names assets `[name]-[hash]-${BUILD_ID}.<ext>` (see webapp/vite.config.js) and index.html
 * references them, so the id rides on the asset suffix. Matching the `-<id>.<ext>` shape (not any
 * 14 digits on the page) keeps an unrelated number from being mistaken for a build id.
 */
export function buildIdFromHtml(html) {
  return (String(html || '').match(/-(\d{14})\.(?:js|css)\b/) || [])[1] || '';
}

/**
 * isTplAdmin(access, accountId) → boolean.
 *
 * Template Studio writes touch the client's REAL WhatsApp Business Account (create/edit/
 * delete live templates, upload example media for review) — restricted to administrators,
 * unlike the rest of the API which any member of the account may use. Shared by the
 * /drip-api tpl_* guard and the template-example upload route below.
 *
 * access is req.dripAccess, set by authGate. A mobile-ticket session carries role:'' on its
 * one account (see auth.js's accessFromClaims) — never 'administrator' — so on mobile only
 * an explicitly granted user (below) reaches a tpl_* action.
 */
function isTplAdmin(access, accountId) {
  return !!access && (access.isSuperAdmin ||
    (access.accounts || []).some((x) => x.id === accountId && x.role === 'administrator'));
}

// Every action a regular account member may reach is named here. This is intentionally an
// allowlist: adding a new store action cannot silently make a write available to every agent.
// The three prefixed modules have their own finer-grained checks immediately below.
const ACCOUNT_MEMBER_ACTIONS = new Set([
  'list', 'enrollments', 'enrollment_status', 'sent_history', 'projected_schedule',
  'labels', 'set_sequence', 'templates', 'storage_usage', 'delivery_stats',
  'campaigns', 'campaign_detail', 'campaign_experiments', 'campaigns_trend',
  'campaigns_tier', 'campaign_inboxes', 'campaign_resend_status',
  'campaign_resend_pending', 'contacts', 'template_media', 'whatsapp_inboxes',
  'compliance', 'record_consent', 'set_suppression', 'suppressed',
]);

export function memberMayUseAction(action) {
  const normalized = String(action || '').toLowerCase();
  return ACCOUNT_MEMBER_ACTIONS.has(normalized) || /^(tpl_|prs_|jrn_)/.test(normalized);
}

// Managing WHO may use the studio is never delegated — otherwise a granted agent could
// grant themselves company. Administrators only, always.
const TPL_ADMIN_ONLY = new Set(['tpl_access', 'tpl_set_access']);
// "May I?" — answerable to any member of the account (it returns booleans about the caller
// and nothing else), so the sidebar can decide whether to show the Templates item.
const TPL_ANY_MEMBER = new Set(['tpl_my_access']);

/**
 * mayUseTemplates(access, accountId, action) → Promise<boolean>.
 * Administrator of the account (or super-admin), or a user an administrator explicitly
 * granted access to (drip.template_access, migration 032). The grant is read per request —
 * revoking it in the UI takes effect on the very next call, with no session to expire.
 */
async function mayUseTemplates(access, accountId, action = '') {
  if (isTplAdmin(access, accountId)) return true;
  if (TPL_ADMIN_ONLY.has(action)) return false;
  try {
    return await hasTemplateAccess(accountId, access && access.userId);
  } catch (err) {
    console.error('[drip-api] template access lookup failed:', err.message);
    return false;   // DB unreachable → deny (an admin still passes above, without a query)
  }
}

/**
 * warmMediaUrl(url) — request a freshly uploaded file through its PUBLIC url so the CDN caches
 * it before any campaign sends with it.
 *
 * Why this exists: Chatwoot passes template media to Meta as `{image: {link: url}}`, never as an
 * uploaded media handle, so Meta fetches the url again for every single message. At campaign rate
 * that is ~45 origin requests a minute against a file no cache has seen, and Meta reports 131053
 * on each fetch it cannot complete. Warming costs a few hundred ms once, at upload.
 *
 * Best-effort by design: a warm cache is an optimisation, so a failure here must never fail the
 * upload — the file is already stored and served.
 */
export async function warmMediaUrl(url, attempts = 3) {
  for (let i = 0; i < attempts; i++) {
    try {
      const r = await fetch(url, { redirect: 'follow' });
      await r.body?.pipeTo(new WritableStream());               // drain: a HEAD would not populate the cache
      if (!r.ok) return false;                                  // 404/500 — retrying will not help
      if (r.headers.get('cf-cache-status') === 'HIT') return true;
    } catch {
      return false;                                             // no egress (tests, offline) — not an error
    }
  }
  return false;                                                 // served, just not confirmed warm
}

export function createApp(config) {
  const enabledModules = new Set(
    Array.isArray(config.enabledModules)
      ? config.enabledModules
      : ['import', 'sequences', 'enhancements'],
  );
  const importEnabled = enabledModules.has('import');
  const sequencesEnabled = enabledModules.has('sequences');
  const enhancementsEnabled = enabledModules.has('enhancements');
  const dataFeaturesEnabled = sequencesEnabled || enhancementsEnabled;

  // Import-only mode serves one authenticated static bundle and must not initialize the
  // sequences database/store. This is the runtime half of install.sh's --modules isolation.
  if (dataFeaturesEnabled) initStore(config);

  const app = express();
  // Flat parameters only: with the default parser `?a[b]=1` arrives as an object, and no page
  // of ours sends one.
  app.set('query parser', 'simple');
  app.disable('x-powered-by');
  app.use(express.json());

  // נתיב המדיה — ברירת מחדל גם כשה-config לא מספק אותו (טסטים), כדי ש-express.static
  // תמיד יקבל root תקין ולא יזרוק "root path required".
  const mediaDir = config.mediaDir || '/app/media';
  // Whatever a stopped engine was still receiving will never be finished.
  if (dataFeaturesEnabled) {
    try { fs.rmSync(incomingDir(mediaDir), { recursive: true, force: true }); }
    catch (err) { console.error('[drip-api] cannot clear unfinished uploads:', err.message); }
  }

  // The build id of the SPA we serve, read once from index.html. The dashboard polls it on
  // /drip-api/health and shows a "refresh" banner when its own compiled-in __BUILD_ID__ differs —
  // so a client on a cached old bundle (the mobile WebView especially) learns an update shipped.
  const buildId = (() => {
    try { return buildIdFromHtml(fs.readFileSync(`${config.webappDist}/index.html`, 'utf8')); }
    catch { return ''; }   // dev / no dist → empty, banner simply never fires
  })();

  // ── health check (PUBLIC — registered before the auth gate) ────────────────
  app.get('/drip-api/health', (_req, res) => res.json({
    ok: true,
    build: buildId,
    deployment: String(config.deployId || ''),
    modules: [...enabledModules],
  }));

  // ── uploaded media (PUBLIC — Meta must fetch it, so it bypasses the auth gate) ──
  // Served from a persistent volume at <publicBase>/media/<file>. Only static GETs;
  // a missing file is a clean 404 (never falls through to the SPA shell).
  if (dataFeaturesEnabled) {
    app.use(
      '/media',
      // By default only a FILE that starts with a dot is skipped; 'ignore' covers folders too, and
      // unfinished uploads wait in one (src/upload.js).
      express.static(mediaDir, { fallthrough: true, index: false, maxAge: '7d', dotfiles: 'ignore' }),
      (_req, res) => res.status(404).json({ ok: false, error: 'not found' })
    );
  }

  // ── built SPA assets (PUBLIC — registered BEFORE the auth gate) ────────────
  // /assets/* is Vite's content-hashed output: the same JavaScript and CSS for every tenant,
  // carrying no customer data. Gating it bought nothing (the app is inert without an API
  // session) and cost two real problems:
  //
  //   1. Latency — the gate verifies every request against Chatwoot's /api/v1/profile, so
  //      each asset paid a Rails round-trip. Measured in production: 10.8 s for one bundle.
  //   2. A cacheable 401 — an asset request without a session got a 401, and a proxy that
  //      stamps `Cache-Control: max-age` on anything ending in .js then pinned that 401 to
  //      the bundle's URL at the CDN. Every logged-in user got the cached 401 instead of the
  //      JavaScript, and the dashboard rendered as a blank white page for a full day.
  //
  // Serving them publicly removes the failure mode at its root: there is no 401 left to cache.
  // The API below stays gated — that is where the tenant data actually lives.
  if (config.webappDist && dataFeaturesEnabled) {
    app.use(
      '/assets',
      express.static(`${config.webappDist}/assets`, {
        index: false,
        fallthrough: true,
        immutable: true,      // the filename IS the content hash — safe forever
        maxAge: '1y',
      }),
      (_req, res) => res.status(404).json({ ok: false, error: 'not found' })
    );
  }

  // ── journey hook (PUBLIC — Chatwoot דוחף אירועי זמן-אמת; הנתיב נושא סוד לכל חשבון) ──
  // עונים 200 מיד ומעבדים אחר-כך: WebhookJob של Chatwoot לא צריך להמתין לביצוע הגרף,
  // וכישלון עיבוד אצלנו לא מייצר retries שמכפילים הודעות. סוד-אב ריק = הדלת לא קיימת.
  //
  // 🔒 בידוד דיירים: הסוד בנתיב הוא HMAC(master, account_id) ספציפי לחשבון, לא סוד גלובלי.
  // אנחנו מאמתים שהוא תואם ל-account.id שבגוף הבקשה, בהשוואת זמן-קבוע. כך אדמין של דייר A
  // שרואה את ה-webhook שלו (Settings→Integrations) יודע רק את הסוד של A, ולא יכול לזייף
  // אירוע עבור דייר B — הוא לא יכול לחשב HMAC(master, B) בלי סוד-האב.
  if (sequencesEnabled && config.journeyHookSecret) {
    const journeysCtx = makeJourneysCtx({ query, makeClient, makeDbReads, config });
    app.post('/drip-api/journey-hook/:secret', (req, res) => {
      const id = req.body?.account?.id;
      const accountId = typeof id === 'number' || typeof id === 'string' ? Number(id) : 0;
      const expected = accountId ? perAccountHookToken(config.journeyHookSecret, accountId) : '';
      if (!sameSecret(req.params.secret, expected)) return res.status(404).end();
      res.json({ ok: true });
      handleJourneyHook(journeysCtx, req.body || {}).catch((e) =>
        console.error('[journeys] hook error:', e.message)
      );
    });
  }

  // ── external journey intake (PUBLIC URL, authenticated in Authorization header) ──
  // Synchronous by design: Make continues only after the contact/conversation exists and the
  // first template node has started. The per-account credential never appears in this URL.
  if (sequencesEnabled && config.journeyIntakeSecret) {
    const journeysCtx = makeJourneysCtx({ query, makeClient, makeDbReads, config });
    app.post('/drip-api/journey-intake/:accountId', guarded(async (req, res) => {
      const accountId = Number(req.params.accountId);
      const expected = accountId
        ? perAccountIntakeToken(config.journeyIntakeSecret, accountId)
        : '';
      if (!validIntakeAuthorization(req.headers.authorization, expected)) {
        return res.status(404).end();
      }
      res.set('Cache-Control', 'no-store');
      try {
        const result = await handleJourneyIntake(journeysCtx, req.body || {}, accountId);
        return res.json({ ok: true, ...result });
      } catch (error) {
        const code = error?.code || 'intake_failed';
        console.error(`[journeys] intake failed for account ${accountId}: ${code}`);
        if (code === 'intake_processing' || code === 'intake_attempt_superseded') {
          res.set('Retry-After', '5');
        }
        return res.status(Number(error?.status) || 500).json({ ok: false, error: code });
      }
    }));
  }

  // ── auth gate ──────────────────────────────────────────────────────────────
  // The panel + API are reachable on the open web (Caddy /drip/ → engine). Everything
  // below this line requires a valid Chatwoot session cookie (verified against
  // GET /api/v1/profile). This guards the JSON API (incl. `enrollments`, which returns real
  // customer phone numbers) and the SPA shell.
  //
  // The gate also opens for a ticket signed by Chatwoot (config.ssoSecret) — that is the only way
  // the mobile app's WebView, which has no cookie jar, can get in without a second login. It needs
  // the pool to spend the ticket exactly once (src/sso.js). Tests pass their own pool/secret.
  app.use(authGate({
    ...config,
    pool: config.pool || (dataFeaturesEnabled ? getPool(config) : null),
  }));

  const requireModule = enabled => (req, res, next) => {
    if (enabled) return next();
    return res.status(404).json({ ok: false, error: 'module disabled' });
  };
  app.use('/drip-api/media', requireModule(dataFeaturesEnabled));
  app.use('/drip-api/template-example', requireModule(sequencesEnabled));
  app.use('/drip-api/campaign-csv', requireModule(dataFeaturesEnabled));

  // ── media upload (AUTHED) ──────────────────────────────────────────────────
  // Drag-drop a file → validated against WhatsApp limits → stored on the volume →
  // returns a public URL (no link to paste). Raw body (no multer dependency).
  app.post(
    '/drip-api/media',
    guarded(async (req, res) => {
      const locale = req.query.locale === 'en' ? 'en' : 'he'; // שפת שגיאות ל-UI (מחוץ ל-try כדי שה-catch יראה)
      let upload;
      try {
        const accountId = queryId(req.query.account_id);
        if (!accountId) return res.status(400).json({ ok: false, error: 'account_id required' });
        const format = String(req.query.format || '').toUpperCase();
        const mime = String(req.headers['content-type'] || '');
        let origName = String(req.headers['x-filename'] || '');
        try { origName = decodeURIComponent(origName); } catch { /* keep raw */ }
        upload = await receiveUpload(req, mediaDir, accountId);
        const { size: byteSize, sha256 } = upload;

        const v = validateWhatsAppMedia({ format, mime, byteSize }, locale);
        if (!v.ok) return res.status(400).json({ ok: false, error: v.error });

        // Meta re-fetches this URL for EVERY message of a campaign, so a URL nobody has
        // requested yet meets the full send rate at origin and answers 131053. Re-uploading a
        // file we already host would mint exactly such a cold URL — hand back the warm one.
        const dup = await query(
          `SELECT file FROM drip.media
            WHERE account_id = $1 AND sha256 = $2
            ORDER BY created_at LIMIT 1`,
          [accountId, sha256]
        );
        if (dup.length) {
          const file = dup[0].file;
          return res.json({
            ok: true,
            data: { url: `${config.publicBase}/media/${file}`, file, byteSize, mime, deduped: true },
          });
        }

        const id = randomUUID();
        const file = `${id}.${extForMime(mime)}`;
        await fs.promises.rename(upload.file, path.join(mediaDir, file));
        await query(
          `INSERT INTO drip.media (id, account_id, file, orig_name, mime, byte_size, sha256)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [id, accountId, file, origName.slice(0, 255), mime.slice(0, 255), byteSize, sha256]
        );
        const url = `${config.publicBase}/media/${file}`;
        // Genuinely new file: pull it through the CDN before anyone can send with it, so the
        // campaign meets a cache HIT instead of hammering origin. Blocking on purpose — the
        // URL must be warm by the time the caller holds it.
        await warmMediaUrl(url);
        return res.json({ ok: true, data: { url, file, byteSize, mime } });
      } catch (err) {
        console.error('[drip-api] media upload error:', err.message);
        if (err.reasonHe) {   // refused while it was received (src/upload.js)
          return res.status(err.status).json({ ok: false, error: locale === 'en' ? err.message : err.reasonHe });
        }
        return res.status(500).json({ ok: false, error: locale === 'en' ? 'Upload failed' : 'העלאה נכשלה' });
      } finally {
        await upload?.discard();
      }
    })
  );

  // ── template example media (AUTHED, ADMIN ONLY) ─────────────────────────────
  // A template with a media header (IMAGE/VIDEO/DOCUMENT) needs one example file at
  // *creation* time for Meta's review — a separate flow from /drip-api/media (which stores
  // a file for a live send). Same raw-body pattern as that route; Meta's Resumable Upload
  // API does the actual work (src/templates.js's uploadExampleMedia).
  //
  // The admin check runs in its OWN middleware, BEFORE the upload is received: a non-admin
  // request is rejected without ever storing its (up to 110MB) body.
  app.post(
    '/drip-api/template-example',
    guarded(async (req, res, next) => {
      const accountId = queryId(req.query.account_id);
      if (!(await mayUseTemplates(req.dripAccess, accountId))) {
        return res.status(403).json({ ok: false, error: 'administrator role required' });
      }
      next();
    }),
    guarded(async (req, res) => {
      const locale = req.query.locale === 'en' ? 'en' : 'he';
      let upload;
      try {
        const accountId = queryId(req.query.account_id);
        const inboxId = queryId(req.query.inbox_id);
        if (!accountId || !inboxId) {
          return res.status(400).json({ ok: false, error: 'account_id and inbox_id required' });
        }
        const mime = String(req.headers['content-type'] || '');
        upload = await receiveUpload(req, mediaDir, accountId);
        if (!upload.size) {
          return res.status(400).json({ ok: false, error: locale === 'en' ? 'The file is empty' : 'הקובץ ריק' });
        }

        const { handle } = await uploadExampleMedia({
          accountId, inboxId, mime, size: upload.size, body: bytesOf(upload.file),
        });
        return res.json({ ok: true, data: { handle } });
      } catch (err) {
        console.error('[drip-api] template-example upload error:', err.message);
        // "validation/meta" (a rejected file, an unavailable capability) → 400, matching
        // /drip-api/media's shape; a genuine unexpected failure (e.g. the DB read that
        // resolves the channel) falls through to 500, same as every other action's errors.
        // The text of such a failure names our own parts (the database host, a query), so it stays
        // in the log.
        const status = err.reasonHe ? err.status : err.metaCode != null ? 400 : 500;
        const msg = status === 500 ? '' : locale !== 'en' && err.reasonHe ? err.reasonHe : err.message;
        return res.status(status).json({ ok: false, error: msg || (locale === 'en' ? 'Upload failed' : 'העלאה נכשלה') });
      } finally {
        await upload?.discard();
      }
    })
  );

  // ── campaign CSV download (AUTHED — registered after the gate) ─────────────
  // ניווט רגיל של הדפדפן אל קובץ עם Content-Disposition: attachment. קיים כי הורדת
  // blob בצד הלקוח נכשלת בשקט ב-Safari בתוך ה-iframe של ה-overlay ב-Chatwoot —
  // בעוד שהורדת-שרת עובדת מכל הקשר. authGate כבר אימת session + הרשאה ל-account_id.
  // סינון: ?statuses=read,failed,notsent&reply=yes|no (ריק = הכל) — ראו campaignCsv.js.
  app.get('/drip-api/campaign-csv', guarded(async (req, res) => {
    const locale = req.query.locale === 'en' ? 'en' : 'he';
    try {
      const accountId = queryId(req.query.account_id);
      const campaignId = queryId(req.query.campaign_id);
      if (!accountId || !campaignId) {
        return res.status(400).json({ ok: false, error: 'account_id and campaign_id required' });
      }
      const detail = await getCampaignDetail(query, accountId, campaignId);
      if (!detail) return res.status(404).json({ ok: false, error: 'campaign not found' });

      const filter = parseFilter(req.query);
      const filtered = filter.statuses.size > 0 || filter.reply !== 'all';
      // origin לקישורי השיחות בקובץ — מה-publicBase (https://host/drip → https://host)
      let origin = '';
      try { origin = new URL(config.publicBase).origin; } catch { /* בלי קישורים */ }
      const csv = toCsv(filterRows(buildRows(detail), filter), { locale, origin, accountId });

      const name = csvFileName(detail.campaign, { locale, filtered });
      res.set('Content-Type', 'text/csv; charset=utf-8');
      // filename* (RFC 5987) — שם עברי; filename פשוט כ-fallback לדפדפנים עתיקים
      res.set('Content-Disposition',
        `attachment; filename="campaign-${campaignId}.csv"; filename*=UTF-8''${encodeURIComponent(name)}`);
      res.set('Cache-Control', 'no-store');
      return res.send(csv);
    } catch (err) {
      console.error('[drip-api] campaign-csv error:', err.message);
      return res.status(500).json({ ok: false, error: locale === 'en' ? 'Export failed' : 'הייצוא נכשל' });
    }
  }));

  // ── main API endpoint ─────────────────────────────────────────────────────
  app.post('/drip-api', guarded(async (req, res) => {
    const accountId = queryId(req.query.account_id);
    if (!accountId) {
      return res.status(400).json({ ok: false, error: 'account_id required in query string' });
    }

    const body = req.body || {};
    const action = typeof body.action === 'string' ? body.action.toLowerCase() : '';
    if (!action) {
      return res.status(400).json({ ok: false, error: 'action required in request body' });
    }

    // Dashboard enhancements need only read-only campaign metrics plus the campaign media
    // mapping used by Chatwoot's native modal. With `sequences` disabled, every other action
    // (enrollment, journey, template studio, resend, presence, etc.) is unreachable even
    // though the shared sidecar image contains its implementation.
    const enhancementActions = new Set([
      'campaigns', 'campaign_detail', 'campaign_experiments', 'campaigns_trend',
      'campaigns_tier', 'template_media', 'save_template_media',
    ]);
    if (!sequencesEnabled && (!enhancementsEnabled || !enhancementActions.has(action))) {
      return res.status(404).json({ ok: false, error: 'module disabled' });
    }

    const payload = body.payload && typeof body.payload === 'object'
      ? body.payload
      : (body || {});

    // Template Studio actions operate on the client's real WABA — administrators of the
    // account, plus any user an administrator granted access to. req.dripAccess is attached
    // by authGate. tpl_my_access is the one exception: every member may ask about itself.
    if (/^tpl_/.test(action)) {
      const admin = isTplAdmin(req.dripAccess, accountId);
      if (!TPL_ANY_MEMBER.has(action) && !(await mayUseTemplates(req.dripAccess, accountId, action))) {
        return res.status(403).json({ ok: false, error: 'administrator role required' });
      }
      // The server's own session identity always wins — never trust a client-sent __actor
      // or __isAdmin. payload is attacker-controlled up to this point, __actor lands straight
      // in the template_audit log and __isAdmin decides tpl_my_access's answer, so overwriting
      // them (not merely defaulting them) is what keeps both honest.
      payload.__actor = { uid: String(req.dripAccess.userId ?? ''), name: '' };
      payload.__isAdmin = admin;
    }

    // שליחה מחדש לנכשלים בקמפיין — פעולת outbound אמיתית (הודעות יוצאות ללקוחות),
    // ולכן שמורה לאדמינים של החשבון, כמו קמפיינים ב-Chatwoot עצמו. הסטטוס פתוח לכל
    // חבר — הוא מחזיר את אותם נתונים שדוח הקמפיין ממילא מציג.
    // תזמון וביטול תזמון הם אותה פעולה בדיוק, רק בהשהיה — אותו שער בדיוק.
    if (['campaign_resend', 'campaign_resend_schedule', 'campaign_resend_unschedule'].includes(action)
        && !isTplAdmin(req.dripAccess, accountId)) {
      return res.status(403).json({ ok: false, error: 'administrator role required' });
    }

    // Presence: קריאה/כתיבה של הגדרות "נקרא"/"מקליד" — אדמינים בלבד. שני חריגים
    // פתוחים לכל חבר: prs_typing (ממסר הקלדה מתוך שיחה — נציג מקליד, לא מגדיר) ו-
    // prs_get (המסך רק מציג). זהות מהשרת, לא מהלקוח — אותו כלל כמו tpl_/jrn_.
    if (/^prs_/.test(action)) {
      const PRS_ANY_MEMBER = new Set(['prs_typing', 'prs_get']);
      if (!PRS_ANY_MEMBER.has(action) && !isTplAdmin(req.dripAccess, accountId)) {
        return res.status(403).json({ ok: false, error: 'administrator role required' });
      }
    }

    // בונה פלואו: ניהול (שמירה/מחיקה/הפעלה-כיבוי) לאדמינים בלבד; רשימה והפעלה-ידנית
    // פתוחות לכל חבר בחשבון — נציג מזניק פלואו מתוך שיחה, אבל לא עורך אותו.
    // זהות הפועל נקבעת בשרת (לעולם לא מהלקוח) כדי ש-jrn_launch יוכל לאכוף ראיית-שיחה.
    if (/^jrn_/.test(action)) {
      const JRN_ANY_MEMBER = new Set(['jrn_list', 'jrn_launch']);
      const admin = isTplAdmin(req.dripAccess, accountId);
      if (!JRN_ANY_MEMBER.has(action) && !admin) {
        return res.status(403).json({ ok: false, error: 'administrator role required' });
      }
      payload.__actor = { uid: Number(req.dripAccess?.userId) || null, isAdmin: admin };
    }

    // A consent record is evidence: who wrote it, and when. Both are the server's to say (the
    // signed-in user, and now()), so whatever the request claims about either is dropped.
    if (action === 'record_consent' || action === 'consent_by_label') {
      payload.by = String(req.dripAccess?.userId ?? 'unknown');
      delete payload.granted_at;
    }

    // Stopping marketing to a contact is open to every member. Lifting a stop is not: most of these
    // contacts asked for it. There are two ways to lift one, set_suppression and the `force` of
    // set_sequence. A member does not write over a stop that exists either (__addOnly), because its
    // reason and its scope decide what it covers and whether it ends by itself.
    if (action === 'set_suppression' || (action === 'set_sequence' && payload.force)) {
      const admin = isTplAdmin(req.dripAccess, accountId);
      const adds = action === 'set_suppression' && (payload.suppressed ?? true) === true;
      if (!admin && !adds) {
        return res.status(403).json({ ok: false, error: 'administrator role required' });
      }
      payload.__addOnly = !admin;
    }

    // Everything not explicitly listed as safe for a normal member is account-admin only.
    // This protects sequence editing, bulk enrollment, WhatsApp routing, reusable media,
    // compliance configuration and safety-resume/alert actions — including future actions that
    // a developer adds to store.js but forgets to classify here.
    if (!memberMayUseAction(action) && !isTplAdmin(req.dripAccess, accountId)) {
      return res.status(403).json({ ok: false, error: 'administrator role required' });
    }

    try {
      const result = await handleAction(accountId, action, payload);

      // Unwrap the store result into the { ok, data } wire format.
      // sequencesApi.js's call() does: return json.data
      //   list      → json.data must be the array   → use result.sequences
      //   save      → json.data must be the object  → use result.sequence
      //   others    → json.data = result.data
      let data;
      if (action === 'list') {
        data = result.sequences;
      } else if (action === 'save') {
        data = result.sequence;
      } else {
        data = result.data;
      }

      return res.json({ ok: true, data });
    } catch (err) {
      console.error(`[drip-api] action=${action} account_id=${accountId}:`, err.message);
      return res.status(500).json({ ok: false, error: 'request failed' });
    }
  }));

  // ── static serving of webapp (LAST — catch-all) ───────────────────────────
  // Caddy serves /drip/ → engine; express serves the built webapp from webappDist.
  // Must be registered after all API routes so API paths take priority.
  //
  // Cache policy is set HERE rather than left to the proxy, because getting it wrong is
  // invisible and lethal: assets pass through the auth gate, so any blanket "cache every .js
  // for a day" rule at the proxy also caches the gate's 401 — and a single unauthenticated
  // request for a freshly-deployed bundle pins that 401 at the CDN edge, blanking the
  // dashboard for everyone (see the `deny` comment in auth.js).
  //   /assets/*  — Vite content-hashes these, so the URL changes whenever the bytes do.
  //                Immutable is safe and correct.
  //   everything else (index.html, the SPA shell) — must be revalidated, or a deploy would
  //                keep serving an index.html that points at bundles that no longer exist.
  if (config.webappDist && importEnabled) {
    app.use('/smart-import', express.static(`${config.webappDist}/smart-import`, {
      index: false,
      fallthrough: false,
      immutable: true,
      maxAge: '1y',
    }));
  }

  if (config.webappDist && dataFeaturesEnabled) {
    // The catch-all static root also contains the pre-merged smart-import directory. Block
    // that path explicitly when import was not selected, or a guessed URL would still deploy
    // an unselected module even though its Chatwoot button is absent.
    if (!importEnabled) {
      app.use('/smart-import', (_req, res) => res.status(404).json({ ok: false, error: 'module disabled' }));
    }
    if (!sequencesEnabled && enhancementsEnabled) {
      // Dashboard-only reuses the compiled CampaignsView, but must not expose the rest of
      // the sequences SPA through a guessed root URL. The native campaign enhancement opens
      // this exact deep link; every other SPA entry point is disabled.
      app.use((req, res, next) => {
        if (req.method !== 'GET' || (req.path !== '/' && req.path !== '/index.html')) return next();
        if (String(req.query?.tab || '') === 'campaigns') return next();
        return res.status(404).json({ ok: false, error: 'module disabled' });
      });
    }
    app.use(express.static(config.webappDist, {
      setHeaders: (res, filePath) => {
        res.set(
          'Cache-Control',
          /[\\/]assets[\\/]/.test(filePath)
            ? 'public, max-age=31536000, immutable'
            : 'no-cache'
        );
      },
    }));
  }

  app.use(answerError);
  return app;
}
