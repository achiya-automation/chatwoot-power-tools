import http from 'node:http';
import { createApp } from '../src/api.js';
import { runMigrations } from '../src/migrate.js';

/**
 * Shared test setup.
 *
 * ── setupDb ────────────────────────────────────────────────────────────────────
 * Several migrations define SQL functions over Chatwoot's own tables (007 reads
 * public.conversations, 013 reads public.contacts.custom_attributes, …). Postgres validates
 * the body of a LANGUAGE sql function AT CREATION, so those migrations fail outright if the
 * Chatwoot tables do not exist yet.
 *
 * In production they always do. In tests they exist only because each file scaffolds the
 * handful of tables IT needs with CREATE TABLE IF NOT EXISTS — against one shared database,
 * in whatever order `node --test` happens to walk the directory (readdir order, not
 * alphabetical, and not stable across filesystems). The suite therefore only passed when the
 * file that happened to run first created the right tables with the right columns. Adding a
 * test file reshuffled the order and made unrelated tests fail.
 *
 * setupDb removes the dependency on that accident: scaffold the FULL Chatwoot surface first,
 * then migrate. Idempotent, and safe to call from every beforeEach.
 */
export async function setupDb(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS public.accounts (
    id int PRIMARY KEY, name text)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS public.contacts (
    id int PRIMARY KEY, account_id int, name text, phone_number text, email text,
    custom_attributes jsonb DEFAULT '{}'::jsonb)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS public.conversations (
    id int PRIMARY KEY, display_id int, account_id int, contact_id int,
    contact_inbox_id int, inbox_id int, campaign_id int,
    custom_attributes jsonb DEFAULT '{}'::jsonb, cached_label_list text)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS public.messages (
    id int, conversation_id int, account_id int, message_type int, content text,
    status int, content_attributes json, source_id text, created_at timestamp)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS public.agent_bots (
    id int PRIMARY KEY, account_id int, name text, description text, bot_type int,
    bot_config jsonb DEFAULT '{}'::jsonb, created_at timestamp, updated_at timestamp)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS public.campaigns (
    id int PRIMARY KEY, display_id int, account_id int, inbox_id int, title text,
    message text, campaign_type int, campaign_status int,
    audience jsonb DEFAULT '[]'::jsonb, template_params jsonb DEFAULT '{}'::jsonb,
    scheduled_at timestamp, created_at timestamp)`);
  await pool.query('ALTER TABLE public.conversations ADD COLUMN IF NOT EXISTS contact_inbox_id int');
  await pool.query('ALTER TABLE public.conversations ADD COLUMN IF NOT EXISTS inbox_id int');
  await pool.query('ALTER TABLE public.conversations ADD COLUMN IF NOT EXISTS campaign_id int');
  await pool.query('ALTER TABLE public.conversations ADD COLUMN IF NOT EXISTS assignee_agent_bot_id int');
  await pool.query('ALTER TABLE public.messages ADD COLUMN IF NOT EXISTS source_id text');
  await pool.query('ALTER TABLE public.messages ADD COLUMN IF NOT EXISTS private boolean DEFAULT false');
  // journeys: convState מסנן הודעות של נציג אנושי (sender_type='User') — כמו ב-Chatwoot האמיתי.
  await pool.query('ALTER TABLE public.messages ADD COLUMN IF NOT EXISTS sender_type text');
  await pool.query('ALTER TABLE public.messages ADD COLUMN IF NOT EXISTS sender_id int');
  await pool.query("ALTER TABLE public.messages ADD COLUMN IF NOT EXISTS additional_attributes jsonb DEFAULT '{}'::jsonb");
  // real Chatwoot has these; the journeys jrn_launch visibility check reads them.
  await pool.query('ALTER TABLE public.conversations ADD COLUMN IF NOT EXISTS assignee_id int');
  await pool.query("ALTER TABLE public.accounts ADD COLUMN IF NOT EXISTS settings jsonb DEFAULT '{}'::jsonb");
  await pool.query(`CREATE TABLE IF NOT EXISTS public.inboxes (
    id int PRIMARY KEY, account_id int, name text, channel_type text, channel_id int)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS public.agent_bot_inboxes (
    id int PRIMARY KEY, inbox_id int, agent_bot_id int, status int DEFAULT 0)`);
  // keep in lockstep with modules/sequences/engine/test/reads.test.js
  await pool.query(`CREATE TABLE IF NOT EXISTS public.channel_whatsapp (
    id int PRIMARY KEY, phone_number text, provider text DEFAULT 'whatsapp_cloud',
    provider_config jsonb DEFAULT '{}'::jsonb,
    message_templates jsonb DEFAULT '{}'::jsonb,
    message_templates_last_updated timestamp)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS public.contact_inboxes (
    id int PRIMARY KEY, contact_id int, inbox_id int, source_id text)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS public.labels (
    id int PRIMARY KEY, account_id int, title text)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS public.tags (
    id int PRIMARY KEY, name text)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS public.taggings (
    id int PRIMARY KEY, tag_id int, taggable_type text, taggable_id int, context text)`);
  // 4.17 native per-recipient tracking (statuses queued:0 skipped:1 sent:2 delivered:3
  // read:4 failed:5) — the campaign queries read it first, drip is the fallback.
  await pool.query(`CREATE TABLE IF NOT EXISTS public.campaign_recipients (
    id int PRIMARY KEY, account_id int, campaign_id int, contact_id int, inbox_id int,
    source_id text, status int DEFAULT 0, error_code text, error_title text,
    error_message text, message_content text,
    sent_at timestamp, delivered_at timestamp, read_at timestamp, failed_at timestamp,
    created_at timestamp DEFAULT (now() AT TIME ZONE 'UTC'),
    updated_at timestamp DEFAULT (now() AT TIME ZONE 'UTC'))`);
  await runMigrations(pool);
}

/**
 * ── relaxCompliance ────────────────────────────────────────────────────────────
 * The compliance gate ships with production-safe defaults: marketing requires a consent
 * record (Meta's "Expected" rule) and one marketing template per contact per 24h. Every
 * pre-existing test in this suite seeds bare contacts with no consent row, because they
 * were written before the gate existed — and they are about SCHEDULING and DELIVERY, not
 * consent. Leaving the gate on would make them all assert "nothing was sent", which tests
 * the gate rather than the thing they exist to test.
 *
 * So those files relax the gate explicitly. The gate itself is covered where it belongs:
 *   - compliance.test.js — every rule, as pure logic
 *   - gate.test.js       — the gate wired into the real reconciler, against a real DB
 */
export async function relaxCompliance(pool, accounts = [1, 2, 3, 5, 7, 9]) {
  for (const id of accounts) {
    await pool.query(
      // שעות השקט חייבות להירפות כאן גם הן. ברירת המחדל בסכימה היא 21:00–08:00, ו-qs===qe
      // מבטל את החלון — בלי זה כל טסט שמסתמך על reconcile עבר ביום ונכשל בלילה.
      `INSERT INTO drip.compliance
         (account_id, require_consent, max_marketing_per_day, quiet_start_hour, quiet_end_hour)
       VALUES ($1, false, 9999, 0, 0)
       ON CONFLICT (account_id) DO UPDATE
         SET require_consent = false, max_marketing_per_day = 9999,
             quiet_start_hour = 0, quiet_end_hour = 0`,
      [id]
    );
  }
}

/** Grant consent to every contact that currently exists — for tests that keep the gate ON. */
export async function grantConsentToAll(pool, source = 'lead_ad') {
  await pool.query(
    `INSERT INTO drip.contact_state (account_id, contact_id, consent_source, consent_at)
     SELECT c.account_id, c.id, $1, now()
       FROM public.contacts c
      WHERE c.account_id IS NOT NULL
     ON CONFLICT (account_id, contact_id) DO UPDATE
       SET consent_source = EXCLUDED.consent_source, consent_at = EXCLUDED.consent_at`,
    [source]
  );
}

/**
 * One call of the panel's API, signed in as `user` with `role` in `account`.
 * @returns {Promise<{status: number, body: object}>}
 */
export async function panelCall({ account, user, role }, action, payload) {
  const app = createApp({
    databaseUrl: process.env.DATABASE_URL_TEST,
    chatwootBaseUrl: 'http://chatwoot.invalid',
    fetchImpl: async () => ({
      status: 200, json: async () => ({ id: user, accounts: [{ id: account, role }] }),
    }),
  });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const session = { 'access-token': 'test-token', client: 'test-client', uid: 'agent@example.test' };
    const res = await fetch(`http://127.0.0.1:${server.address().port}/drip-api?account_id=${account}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        connection: 'close',
        cookie: `cw_d_session_info=${encodeURIComponent(JSON.stringify(session))}`,
      },
      body: JSON.stringify({ action, payload }),
    });
    return { status: res.status, body: await res.json() };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}
