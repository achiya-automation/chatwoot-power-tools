/**
 * suppression_lift.test.js — a stop is lifted by an administrator, never by an ordinary member.
 *
 * Most suppressed contacts asked to stop. Any member may stop marketing to a contact; taking a stop
 * away is for administrators, whichever way it is tried: set_suppression, the `force` of set_sequence,
 * or a weaker stop written over the one that is there.
 *
 * Run: DATABASE_URL_TEST=postgres://localhost:5432/drip_test node --test test/suppression_lift.test.js
 */
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { panelCall, setupDb } from './helpers.js';
import { getPool, query } from '../src/db.js';

const pool = getPool({ databaseUrl: process.env.DATABASE_URL_TEST });

const ACCT = 9711;
const ASKED = 97111;    // wrote "stop": out of everything, for good
const OPEN = 97112;     // nothing on record

beforeEach(async () => {
  await setupDb(pool);
  await query('DELETE FROM drip.contact_state WHERE account_id = $1', [ACCT]);
  await query('DELETE FROM public.contacts WHERE account_id = $1', [ACCT]);
  await query("INSERT INTO public.contacts (id, account_id, name) VALUES ($1, $3, 'Test'), ($2, $3, 'Test')", [ASKED, OPEN, ACCT]);
  await query(`INSERT INTO drip.contact_state (account_id, contact_id, suppressed_at, suppressed_reason, suppressed_scope)
               VALUES ($1, $2, now(), 'keyword', 'all')`, [ACCT, ASKED]);
});

after(() => pool.end());

const as = (role) => (action, payload) => panelCall({ account: ACCT, user: 4242, role }, action, payload);
const stop = async (contact) => (await query(
  `SELECT suppressed_reason AS reason, suppressed_scope AS scope FROM drip.contact_state
    WHERE account_id = $1 AND contact_id = $2 AND suppressed_at IS NOT NULL`,
  [ACCT, contact]
))[0];

test('a member cannot lift a stop, whichever way', async () => {
  const agent = as('agent');
  for (const suppressed of [false, 'false', 'no', 0, '']) {
    const r = await agent('set_suppression', { contact_id: ASKED, suppressed });
    assert.deepEqual(r, { status: 403, body: { ok: false, error: 'administrator role required' } }, String(suppressed));
  }
  const forced = await agent('set_sequence', { contact_id: ASKED, sequence: 'welcome', force: true });
  assert.equal(forced.status, 403);

  // The same stop, as one that covers less and ends by itself.
  const weaker = await agent('set_suppression', { contact_id: ASKED, suppressed: true, reason: 'saturated', scope: 'marketing' });
  assert.equal(weaker.status, 200);
  assert.deepEqual(await stop(ASKED), { reason: 'keyword', scope: 'all' });
});

test('a member stops marketing to a contact, and assigns a sequence to one that is not stopped', async () => {
  const agent = as('agent');
  assert.equal((await agent('set_sequence', { contact_id: OPEN, sequence: 'welcome' })).status, 200);
  assert.deepEqual(await agent('set_suppression', { contact_id: OPEN, suppressed: true }),
    { status: 200, body: { ok: true, data: { ok: true } } });
  assert.deepEqual(await stop(OPEN), { reason: 'manual', scope: 'marketing' });
});

test('an administrator lifts a stop, both ways', async () => {
  const admin = as('administrator');
  assert.equal((await admin('set_suppression', { contact_id: ASKED, suppressed: false })).status, 200);
  assert.equal(await stop(ASKED), undefined);

  assert.equal((await admin('set_suppression', { contact_id: ASKED, suppressed: true })).status, 200);
  assert.ok(await stop(ASKED));
  assert.equal((await admin('set_sequence', { contact_id: ASKED, sequence: 'welcome', force: true })).status, 200);
  assert.equal(await stop(ASKED), undefined);
});
