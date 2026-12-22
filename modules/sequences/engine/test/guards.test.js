/**
 * guards.test.js — the building blocks of src/guards.js, without a server around them
 * (request_guards.test.js checks them through the real app).
 *
 * Run: node --test test/guards.test.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { answerError, guarded, queryId, queryText, sameSecret } from '../src/guards.js';

// ── sameSecret ──────────────────────────────────────────────────────────────
test('sameSecret: true only for the same key, and never throws', () => {
  const key = 'a1b2c3d4'.repeat(8);
  assert.equal(sameSecret(key, key), true);
  assert.equal(sameSecret(Buffer.from(key), Buffer.from(key)), true);
  assert.equal(sameSecret(`${key.slice(0, -1)}0`, key), false);
  assert.equal(sameSecret(key.slice(1), key), false, 'shorter');
  assert.equal(sameSecret(`${key}0`, key), false, 'longer');
  assert.equal(sameSecret('é'.repeat(key.length), key), false, 'same characters, more bytes');
});

test('sameSecret: a missing key never matches, not even another missing one', () => {
  for (const empty of ['', undefined, null, Buffer.alloc(0)]) {
    assert.equal(sameSecret(empty, empty), false);
    assert.equal(sameSecret('key', empty), false);
    assert.equal(sameSecret(empty, 'key'), false);
  }
  for (const odd of [{ toString: 1 }, ['key'], 7, true]) {
    assert.equal(sameSecret(odd, 'key'), false);
    assert.equal(sameSecret('key', odd), false);
  }
});

// ── query parameters ────────────────────────────────────────────────────────
test('queryText / queryId: text or nothing', () => {
  assert.equal(queryText('abc'), 'abc');
  assert.equal(queryId('12'), 12);
  for (const absent of [undefined, null, ['12', '13'], { toString: 1 }]) {
    assert.equal(queryText(absent), '');
    assert.equal(queryId(absent), 0);
  }
  assert.equal(queryId(''), 0);
  assert.equal(queryId('abc'), 0);
});

// ── guarded + answerError ───────────────────────────────────────────────────
async function withApp(register, fn) {
  const app = express();
  register(app);
  app.use((_req, res) => res.json({ ok: true, reached: 'the handler behind the gate' }));
  app.use(answerError);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const logged = [];
  const realError = console.error;
  console.error = (...args) => logged.push(args.join(' '));
  try {
    await fn(`http://127.0.0.1:${server.address().port}`, logged);
  } finally {
    console.error = realError;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}
const ask = async (url, opts = {}) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(2000), ...opts });
  return { status: res.status, body: await res.json() };
};

test('a throw in an async handler is a 500 that says nothing, and the reason is in the log', async () => {
  await withApp((app) => {
    app.get('/late/:key', guarded(async () => { await null; throw new Error('relation "x" does not exist'); }));
    app.get('/early', guarded(() => { throw new Error('before any await'); }));
  }, async (base, logged) => {
    assert.deepEqual(await ask(`${base}/late/a-key-in-the-path`), {
      status: 500, body: { ok: false, error: 'request failed' },
    });
    assert.deepEqual(await ask(`${base}/early`), {
      status: 500, body: { ok: false, error: 'request failed' },
    });
    assert.equal(logged.length, 2);
    assert.match(logged[0], /GET \/late\/:key failed: relation "x" does not exist/);
    assert.doesNotMatch(logged[0], /a-key-in-the-path/, 'a path may carry a key: only its pattern is logged');
  });
});

test('a gate that fails stays closed, whatever it failed with', async () => {
  for (const reason of [new Error('x'), undefined, null, 0, '', 'route', 'router', { toString: 1 }]) {
    await withApp((app) => {
      app.use(guarded(async () => { throw reason; }));
    }, async (base) => {
      const r = await ask(base);
      assert.equal(r.status, 500);
      assert.equal(r.body.reached, undefined);
    });
  }
});

test('a refusal keeps its status and gets the standard name of it, not the message', async () => {
  await withApp((app) => {
    app.use(express.json({ limit: 10 }));
  }, async (base, logged) => {
    const send = (body) => ask(base, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body,
    });
    assert.deepEqual(await send('{"secret'), { status: 400, body: { ok: false, error: 'bad request' } });
    assert.deepEqual(await send(JSON.stringify({ a: 'x'.repeat(50) })), {
      status: 413, body: { ok: false, error: 'payload too large' },
    });
    assert.deepEqual(logged, [], 'a refused request is not a failure of the engine');
  });
});

test('an error after the answer has started closes the connection instead of answering twice', async () => {
  await withApp((app) => {
    app.get('/half', guarded(async (_req, res) => {
      res.write('{"half":');
      throw new Error('broke in the middle');
    }));
  }, async (base) => {
    await assert.rejects(fetch(`${base}/half`).then((r) => r.text()));
    assert.equal((await ask(base)).status, 200, 'the next request is served');
  });
});
