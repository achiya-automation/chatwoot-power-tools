/**
 * db_disconnect.test.js — a database connection that drops inside a transaction costs that
 * transaction, not the engine.
 *
 * The pool stops listening to a connection it hands over, and an 'error' event that nobody hears
 * ends a Node process: here the test runner reports it as the failure of the test.
 *
 * Run: DATABASE_URL_TEST=postgres://localhost:5432/drip_test node --test test/db_disconnect.test.js
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { getPool, query, withTx } from '../src/db.js';

const pool = getPool({ databaseUrl: process.env.DATABASE_URL_TEST });
after(() => pool.end());

test('a connection that drops inside a transaction fails that transaction only', async () => {
  await assert.rejects(withTx(pool, async (c) => {
    const { rows: [{ pid }] } = await c.query('SELECT pg_backend_pid() AS pid');
    const gone = new Promise((resolve) => c.once('end', resolve));   // events.once would listen to 'error' too
    await query('SELECT pg_terminate_backend($1)', [pid]);
    await gone;                                  // the moment nobody runs a statement on it
    throw new Error('what the caller was doing');
  }), /what the caller was doing/, 'the first error is the one that is reported, not the ROLLBACK after it');

  // The dead connection is not handed out again.
  assert.deepEqual(await withTx(pool, async (c) => (await c.query('SELECT 1 AS n')).rows), [{ n: 1 }]);
});

test('a transaction leaves no listener on the connection it gives back', async () => {
  let used;
  await withTx(pool, async (c) => { used = c; });
  const before = used.listenerCount('error');
  for (let i = 0; i < 5; i++) await withTx(pool, async (c) => { assert.equal(c, used); });
  assert.equal(used.listenerCount('error'), before);
});
