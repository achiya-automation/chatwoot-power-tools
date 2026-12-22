/**
 * request_guards.test.js — every request gets an answer, whatever its shape.
 *
 * A value of an unexpected type in a query string, a cookie, a header or a JSON body is a wrong
 * value like any other: it is refused, with the same status and the same neutral text.
 *
 * No database: the pool is never connected, every request below is answered before a query.
 *
 * Run: node --test test/request_guards.test.js
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createApp } from '../src/api.js';
import { perAccountIntakeToken } from '../src/journeyIntake.js';
import { perAccountHookToken } from '../src/journeys.js';

const HOOK_SECRET = 'hook-master-for-tests';
const INTAKE_SECRET = 'intake-master-for-tests';

const cookieWith = (info) => `cw_d_session_info=${encodeURIComponent(JSON.stringify(info))}`;
const TRIPLE = { 'access-token': 'test-token', client: 'test-client', uid: 'agent@example.test' };
const signedIn = { cookie: cookieWith(TRIPLE) };

let base = '';
let server;
let app;
let dist;

before(async () => {
  dist = await mkdtemp(join(tmpdir(), 'cwpt-guards-'));
  await mkdir(join(dist, 'smart-import'), { recursive: true });
  await writeFile(join(dist, 'index.html'), '<html>panel</html>');
  app = createApp({
    databaseUrl: 'postgres://unused-in-this-test',
    chatwootBaseUrl: 'http://chatwoot.test',
    webappDist: dist,
    ssoSecret: 'sso-secret-for-tests',
    journeyHookSecret: HOOK_SECRET,
    journeyIntakeSecret: INTAKE_SECRET,
    fetchImpl: async (_url, opts) => (opts?.headers?.['access-token'] === TRIPLE['access-token']
      ? { status: 200, json: async () => ({ id: 7, accounts: [{ id: 1, role: 'administrator' }] }) }
      : { status: 401, json: async () => ({}) }),
  });
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await rm(dist, { recursive: true, force: true });
});

// A request that is never answered is the failure this file is about, so every call has a deadline.
async function ask(path, { headers = {}, ...opts } = {}) {
  const res = await fetch(`${base}${path}`, {
    ...opts,
    headers: { connection: 'close', ...headers },
    signal: AbortSignal.timeout(2000),
  });
  return { status: res.status, headers: res.headers, text: await res.text() };
}

const post = (path, body, headers = {}) => ask(path, {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...headers },
  body: typeof body === 'string' ? body : JSON.stringify(body),
});

// Nothing that belongs to the inside of the engine: no stack, no path, no error class.
function assertNeutral({ text }) {
  assert.doesNotMatch(text, /node_modules|\bat .+:\d+:\d+|\/src\/|(?:Type|Range|Syntax|URI)Error/);
}

// ── query string ────────────────────────────────────────────────────────────
test('the query string is flat: a bracket is a character of the name, not a structure', () => {
  const parsed = app.get('query parser fn')('a[b]=1&a[]=2&c=3');
  assert.deepEqual({ ...parsed }, { 'a[b]': '1', 'a[]': '2', c: '3' });
});

for (const search of [
  '?k[toString]=1',
  '?k%5BtoString%5D=1',
  '?k[a][b]=1',
  '?account_id[toString]=1',
  '?account_id%5Bx%5D=1',
  '?k=a&k=b',
]) {
  test(`a structured query parameter is not a credential: ${search}`, async () => {
    for (const path of ['/', '/drip-api/campaign-csv']) {
      const r = await ask(`${path}${search}`);
      assert.equal(r.status, 401, `${path}${search}`);
      assertNeutral(r);
    }
  });
}

test('a repeated or structured account_id is a missing account_id, also for a signed-in member', async () => {
  for (const search of ['?account_id=1&account_id=2', '?account_id[toString]=1', '?account_id[]=1']) {
    const r = await post(`/drip-api${search}`, { action: 'list' }, signedIn);
    assert.equal(r.status, 400, search);
    assert.equal(JSON.parse(r.text).ok, false);
  }
});

// ── cookie ──────────────────────────────────────────────────────────────────
const odd = { toString: 1 }; // valid JSON that cannot be turned into text
for (const [field, value] of Object.entries({ 'access-token': odd, client: [odd], uid: odd })) {
  test(`a session cookie whose ${field} is not text is not a session`, async () => {
    const cookie = cookieWith({ ...TRIPLE, [field]: value });
    const r = await ask('/drip-api/campaign-csv?account_id=1', { headers: { cookie } });
    assert.equal(r.status, 401);
    assertNeutral(r);
  });
}

// These two only accompany the credentials: Chatwoot decides about the token itself. So the
// member with a valid token stays signed in (400 = the route's own answer: no campaign_id).
for (const field of ['expiry', 'token-type']) {
  test(`a session cookie whose ${field} is not text is answered like any other`, async () => {
    const cookie = cookieWith({ ...TRIPLE, [field]: odd });
    assert.equal((await ask('/drip-api/campaign-csv?account_id=1', { headers: { cookie } })).status, 400);
    const stranger = cookieWith({ ...TRIPLE, 'access-token': 'not-a-token', [field]: odd });
    assert.equal((await ask('/', { headers: { cookie: stranger } })).status, 401);
  });
}

// ── keys ────────────────────────────────────────────────────────────────────
// Same number of characters, more bytes.
const sameLengthOtherBytes = (key) => 'é'.repeat(key.length);

test('intake: a password with characters outside ASCII is a wrong password', async () => {
  const key = perAccountIntakeToken(INTAKE_SECRET, 1);
  const authorization = `Basic ${Buffer.from(`make:${sameLengthOtherBytes(key)}`).toString('base64')}`;
  const r = await post('/drip-api/journey-intake/1', {}, { authorization });
  assert.equal(r.status, 404);
  assert.equal(r.text, '');
});

test('hook: a key with characters outside ASCII is a wrong key', async () => {
  const key = perAccountHookToken(HOOK_SECRET, 1);
  const r = await post(
    `/drip-api/journey-hook/${encodeURIComponent(sameLengthOtherBytes(key))}`,
    { account: { id: 1 } }
  );
  assert.equal(r.status, 404);
  assert.equal(r.text, '');
});

test('hook: an account id that is not a number or text is a wrong account', async () => {
  const key = perAccountHookToken(HOOK_SECRET, 1);
  for (const id of [{ toString: 1 }, [{ toString: 1 }], [1], true]) {
    const r = await post(`/drip-api/journey-hook/${key}`, { account: { id } });
    assert.equal(r.status, 404, JSON.stringify(id));
    assert.equal(r.text, '');
  }
});

// ── JSON body ───────────────────────────────────────────────────────────────
for (const [name, action] of Object.entries({
  'an object': '{"toString":1}',
  'a list': '["list"]',
  'a number': '7',
  'nested 20,000 levels deep': `${'['.repeat(20_000)}${']'.repeat(20_000)}`,
})) {
  test(`an action that is not text is a missing action: ${name}`, async () => {
    const r = await post('/drip-api?account_id=1', `{"action":${action}}`, signedIn);
    assert.equal(r.status, 400);
    assert.deepEqual(JSON.parse(r.text), { ok: false, error: 'action required in request body' });
  });
}

test('a body that is cut off in the middle ends its own request and no other', async () => {
  const pause = () => new Promise((resolve) => setTimeout(resolve, 30));
  for (const path of [
    '/drip-api?account_id=1',
    `/drip-api/journey-hook/${perAccountHookToken(HOOK_SECRET, 1)}`,
    '/drip-api/journey-intake/1',
  ]) {
    const socket = net.connect(server.address().port, '127.0.0.1');
    socket.write(`POST ${path} HTTP/1.1\r\nHost: engine.test\r\nCookie: ${signedIn.cookie}\r\n`
      + 'Content-Type: application/json\r\nContent-Length: 1000\r\n\r\n{"action":');
    await pause();
    socket.destroy();
    await pause();
    assert.equal((await ask('/drip-api/health')).status, 200, path);
  }
});

// ── the last error middleware ───────────────────────────────────────────────
test('a request express itself refuses is answered as JSON, without internal text', async () => {
  const cases = {
    'a body that is not JSON': [400, () => post('/drip-api?account_id=1', '{"action": secret-word', signedIn)],
    'a body over the JSON limit': [413, () => post('/drip-api?account_id=1', { action: 'x'.repeat(200_000) }, signedIn)],
    'an unknown charset': [415, () => post('/drip-api?account_id=1', '{}', {
      ...signedIn, 'content-type': 'application/json; charset=made-up',
    })],
    'a path with a broken escape': [400, () => post('/drip-api/journey-hook/%E0%A4%A', {})],
    'an import asset that does not exist': [404, () => ask('/smart-import/none.js', { headers: signedIn })],
  };
  for (const [name, [status, send]] of Object.entries(cases)) {
    const r = await send();
    assert.equal(r.status, status, name);
    assert.match(r.headers.get('content-type') || '', /application\/json/, name);
    assert.equal(r.headers.get('cache-control'), 'no-store', name);
    assert.equal(JSON.parse(r.text).ok, false, name);
    assert.doesNotMatch(r.text, /secret-word/, name);
    assertNeutral(r);
  }
});

test('the answers do not name the framework', async () => {
  const r = await ask('/drip-api/health');
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('x-powered-by'), null);
});

// Express 4 ignores the promise of an async handler. A new route is easy to add and easy to
// forget to wrap, so this walks everything that createApp() registered.
test('no async handler is registered without guarded()', () => {
  const bare = [];
  const walk = (stack, where) => {
    for (const layer of stack) {
      if (layer.route) walk(layer.route.stack, layer.route.path);
      else if (layer.handle?.stack) walk(layer.handle.stack, `${where}/…`);
      else if (layer.handle?.constructor?.name === 'AsyncFunction') bare.push(where || layer.handle.name);
    }
  };
  walk(app._router.stack, '');
  assert.deepEqual(bare, []);
});
