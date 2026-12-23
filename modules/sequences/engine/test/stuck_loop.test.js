/**
 * stuck_loop.test.js — an engine whose send loop hangs ends itself, so that Docker starts a new one.
 *
 * A round that never returns stops every message of every account, while the health route still
 * answers. Here the real engine runs in a process of its own, and a lock that this test holds is
 * what its first round waits for.
 *
 * Run: DATABASE_URL_TEST=postgres://localhost:5432/drip_test node --test test/stuck_loop.test.js
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setupDb } from './helpers.js';
import { getPool, query } from '../src/db.js';

const pool = getPool({ databaseUrl: process.env.DATABASE_URL_TEST });
const engineDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

// What the installer does as the owner of the database. The engine does not start before it.
const OWNER_STEPS = fs.readdirSync(path.join(engineDir, 'migrations')).filter((f) => f.endsWith('_role_grants.sql'));
const FAR = '2099-01-01T00:00:00Z';    // a calendar that is known this far ahead is not fetched

after(async () => {
  await query('DELETE FROM drip.schema_migrations WHERE version = ANY($1)', [OWNER_STEPS]);
  await query('DELETE FROM drip.no_send_windows WHERE ends_at = $1', [FAR]);
  await pool.end();
});

test('a round of the send loop that never ends takes the engine down, with the reason in the log', async () => {
  await setupDb(pool);
  await pool.query('TRUNCATE public.inboxes, public.channel_whatsapp');   // no number to ask Meta about
  await query('INSERT INTO drip.schema_migrations (version) SELECT unnest($1::text[]) ON CONFLICT DO NOTHING', [OWNER_STEPS]);
  await query(`INSERT INTO drip.no_send_windows (starts_at, ends_at, kind) VALUES ($1::timestamptz - interval '1 day', $1, 'shabbat')`, [FAR]);

  const lock = await pool.connect();
  const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cwpt-stuck-'));
  let engine;
  try {
    await lock.query('BEGIN; LOCK TABLE drip.account_tokens IN ACCESS EXCLUSIVE MODE');
    engine = spawn(process.execPath, ['src/index.js'], {
      cwd: engineDir,
      env: {
        PATH: process.env.PATH,
        DATABASE_URL: process.env.DATABASE_URL_TEST,
        CHATWOOT_BASE_URL: 'http://127.0.0.1:9',
        PORT: '0',
        MEDIA_DIR: mediaDir,
        RECONCILE_INTERVAL: '50',
        STUCK_LOOP_MS: '500',
      },
    });
    let log = '';
    engine.stdout.on('data', (part) => { log += part; });
    engine.stderr.on('data', (part) => { log += part; });
    const ended = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 20_000);
      engine.once('exit', () => { clearTimeout(timer); resolve(true); });
    });
    assert.ok(ended, `the engine is still running:\n${log}`);
    assert.match(log, /one round of the send loop is still running after 1s/);
  } finally {
    engine?.kill('SIGKILL');
    await lock.query('ROLLBACK').catch(() => {});
    lock.release();
    fs.rmSync(mediaDir, { recursive: true, force: true });
  }
});
