/**
 * consent_identity.test.js — a consent record is evidence: who wrote it, and when.
 *
 * Both are the server's to say. The signed-in user of the request goes into consent_by and the
 * server's clock into consent_at, whatever the body of the request claims about either.
 *
 * Run: DATABASE_URL_TEST=postgres://localhost:5432/drip_test node --test test/consent_identity.test.js
 */
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { setupDb } from './helpers.js';
import { getPool, query } from '../src/db.js';
import { createApp } from '../src/api.js';

const cfg = { databaseUrl: process.env.DATABASE_URL_TEST };
const pool = getPool(cfg);

const ACCT = 9701;
const USER = 4242;
const CLAIMED = { by: 'somebody else', granted_at: '2019-01-01T00:00:00Z' };

beforeEach(async () => {
  await setupDb(pool);
  await query('DELETE FROM drip.contact_state WHERE account_id = $1', [ACCT]);
  await query('DELETE FROM public.contacts WHERE account_id = $1', [ACCT]);
  await query("DELETE FROM public.taggings WHERE taggable_id IN (97011, 97012)");
  await query('DELETE FROM public.tags WHERE id = 9701');
  await query('INSERT INTO public.contacts (id, account_id, name) VALUES (97011, $1, $2), (97012, $1, $2)', [ACCT, 'Test']);
});

after(() => pool.end());

// One call of the panel's API, signed in as USER with the given role in ACCT.
async function call(role, action, payload) {
  const app = createApp({
    ...cfg,
    chatwootBaseUrl: 'http://chatwoot.invalid',
    fetchImpl: async () => ({
      status: 200, json: async () => ({ id: USER, accounts: [{ id: ACCT, role }] }),
    }),
  });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const session = { 'access-token': 'test-token', client: 'test-client', uid: 'agent@example.test' };
    const res = await fetch(`http://127.0.0.1:${server.address().port}/drip-api?account_id=${ACCT}`, {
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

const consents = () => query(
  `SELECT contact_id, consent_by, consent_source, consent_detail,
          consent_at > now() - interval '1 minute' AND consent_at <= now() AS just_now
     FROM drip.contact_state WHERE account_id = $1 ORDER BY contact_id`,
  [ACCT]
);

test('record_consent: written by the signed-in user, now', async () => {
  const r = await call('agent', 'record_consent', {
    contact_ids: [97011], source: 'phone_call', detail: 'agreed on the phone', ...CLAIMED,
  });
  assert.deepEqual(r, { status: 200, body: { ok: true, data: { ok: true, count: 1 } } });
  assert.deepEqual(await consents(), [{
    contact_id: 97011, consent_by: String(USER), consent_source: 'phone_call',
    consent_detail: 'agreed on the phone', just_now: true,
  }]);
});

test('consent_by_label: written by the signed-in user, now', async () => {
  await query("INSERT INTO public.tags (id, name) VALUES (9701, 'signed-form')");
  await query(`INSERT INTO public.taggings (id, tag_id, taggable_type, taggable_id, context)
               VALUES (970111, 9701, 'Contact', 97011, 'labels'), (970112, 9701, 'Contact', 97012, 'labels')
               ON CONFLICT (id) DO NOTHING`);
  const r = await call('administrator', 'consent_by_label', {
    label: 'signed-form', source: 'form', detail: 'signed at the event', ...CLAIMED,
  });
  assert.deepEqual(r, { status: 200, body: { ok: true, data: { ok: true, count: 2 } } });
  for (const row of await consents()) {
    assert.equal(row.consent_by, String(USER));
    assert.equal(row.just_now, true);
  }
});

test('a request that says nothing about who and when gets the same record', async () => {
  await call('agent', 'record_consent', { contact_ids: [97012], source: 'phone_call' });
  const [row] = await consents();
  assert.equal(row.consent_by, String(USER));
  assert.equal(row.just_now, true);
});
