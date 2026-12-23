/**
 * upload.test.js — an uploaded file goes to the disk piece by piece, never into memory whole.
 *
 * A document may weigh 100 MB and the engine runs in a small container, so what an upload costs
 * in memory must not depend on its size or on how many arrive together.
 *
 * Everything runs over loopback: the engine, the client, and a stand-in for the Graph API.
 *
 * Run: DATABASE_URL_TEST=postgres://localhost:5432/drip_test node --test test/upload.test.js
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable, pipeline } from 'node:stream';
import v8 from 'node:v8';
import vm from 'node:vm';
import { setupDb } from './helpers.js';
import { getPool, query } from '../src/db.js';
import { createApp, warmMediaUrl } from '../src/api.js';
import { _resetCapCacheForTests } from '../src/templates.js';

const cfg = { databaseUrl: process.env.DATABASE_URL_TEST };
const pool = getPool(cfg);

const MB = 1024 * 1024;
const ACCT = 9801;
const OTHER = 9802;
const INBOX = 98011;
const COOKIE = `cw_d_session_info=${encodeURIComponent(JSON.stringify({
  'access-token': 'test-token', client: 'test-client', uid: 'agent@example.test',
}))}`;

let mediaDir;
let server;
let base;
let graph;          // the stand-in for the Graph API: counts what it gets, keeps nothing
const realFetch = globalThis.fetch;

/** The folder of unfinished uploads, once it holds `n` files. A file may leave it a moment after the answer. */
async function unfinished(n = 0) {
  let names = [];
  for (let i = 0; i < 200; i++) {
    names = await fs.promises.readdir(path.join(mediaDir, '.incoming')).catch(() => []);
    if (names.length === n) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return names;
}
const stored = async () => (await fs.promises.readdir(mediaDir)).filter((name) => name !== '.incoming');
const listen = async (handler) => {
  const s = http.createServer(handler);
  await new Promise((resolve) => s.listen(0, '127.0.0.1', resolve));
  return s;
};
const engine = (dir) => createApp({
  ...cfg,
  chatwootBaseUrl: 'http://chatwoot.invalid',
  fetchImpl: async () => ({
    status: 200,
    json: async () => ({ id: 7, accounts: [ACCT, OTHER].map((id) => ({ id, role: 'administrator' })) }),
  }),
  mediaDir: dir,
  publicBase: 'http://127.0.0.1:1/drip',   // unreachable on purpose: warming must fail soft
});
const close = (s) => { s.closeAllConnections(); return new Promise((resolve) => s.close(resolve)); };

before(async () => {
  await setupDb(pool);
  await query('DELETE FROM public.inboxes WHERE id = $1', [INBOX]);
  await query('DELETE FROM public.channel_whatsapp WHERE id = $1', [INBOX]);
  await query(`INSERT INTO public.channel_whatsapp (id, phone_number, provider, provider_config)
               VALUES ($1, '+10000000000', 'whatsapp_cloud', $2::jsonb)`,
  [INBOX, JSON.stringify({ api_key: 'test-key', phone_number_id: 'PH', business_account_id: 'WABA' })]);
  await query(`INSERT INTO public.inboxes (id, account_id, name, channel_type, channel_id)
               VALUES ($1, $2, 'WA', 'Channel::Whatsapp', $1)`, [INBOX, ACCT]);

  mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cwpt-upload-'));
  server = await listen(engine(mediaDir));
  base = `http://127.0.0.1:${server.address().port}`;

  graph = await listen((req, res) => {
    const hash = createHash('sha256');
    let size = 0;
    req.on('data', (piece) => { hash.update(piece); size += piece.length; });
    req.on('end', async () => {
      graph.got = { size, sha256: hash.digest('hex'), headers: req.headers };
      await graph.beforeAnswer?.();
      res.end('{"h":"HANDLE"}');
    });
  });
  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (!u.startsWith('https://graph.facebook.com')) return realFetch(url, opts);
    if (u.includes('/app?fields=id')) return Response.json({ id: 'APP' });
    if (u.includes('/flows?')) return Response.json({ data: [] });
    if (u.includes('/uploads?')) { graph.session = u; return Response.json({ id: 'upload:SESSION' }); }
    return realFetch(`http://127.0.0.1:${graph.address().port}/session`, opts);
  };
});
after(async () => {
  globalThis.fetch = realFetch;
  await close(server);
  await close(graph);
  await pool.end();
  fs.rmSync(mediaDir, { recursive: true, force: true });
});
beforeEach(async () => {
  await query('TRUNCATE drip.media CASCADE');
  for (const name of await stored()) fs.rmSync(path.join(mediaDir, name), { force: true });
  _resetCapCacheForTests();
  graph.got = null;
  graph.beforeAnswer = null;
});

// ── the client: sends any size out of one shared piece ──────────────────────
const PIECE = Buffer.alloc(MB, 0x61);
function* pieces(size, first) {
  yield Buffer.from([first]);
  for (let left = size - 1; left > 0; left -= MB) yield PIECE.subarray(0, Math.min(MB, left));
}
async function* bytes(size, first, beforeEnd) {
  let last;
  for (const piece of pieces(size, first)) {
    if (last) yield last;
    last = piece;
  }
  await beforeEnd?.();
  yield last;
}
function sha256Of(size, first) {
  const hash = createHash('sha256');
  for (const piece of pieces(size, first)) hash.update(piece);
  return hash.digest('hex');
}
function send(route, size, { first = 1, headers = {}, beforeEnd } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(`${base}${route}`, {
      method: 'POST',
      agent: false,
      headers: { 'content-type': 'text/plain', 'content-length': size, cookie: COOKIE, ...headers },
    }, (res) => {
      const parts = [];
      res.on('data', (part) => parts.push(part));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(parts).toString() }));
    });
    pipeline(Readable.from(size ? bytes(size, first, beforeEnd) : []), req, (err) => { if (err) reject(err); });
  });
}
const MEDIA = `/drip-api/media?account_id=${ACCT}&format=DOCUMENT&locale=en`;
const EXAMPLE = `/drip-api/template-example?account_id=${ACCT}&inbox_id=${INBOX}&locale=en`;

// A place where `n` transfers wait for each other just before they end. There, in the worst
// moment, `held` is what the buffers of this process hold, in MB (garbage is collected first).
v8.setFlagsFromString('--expose-gc');
const collectGarbage = vm.runInNewContext('gc');
async function buffers() {
  for (let i = 0; i < 3; i++) {
    collectGarbage();
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return process.memoryUsage().arrayBuffers;
}
async function meeting(n) {
  const before = await buffers();
  let open;
  const all = new Promise((resolve) => { open = resolve; });
  const point = {
    held: null,
    async arrive() {
      n -= 1;
      if (!n) {
        point.held = Math.round((await buffers() - before) / MB);
        open();
      }
      return all;
    },
  };
  return point;
}

// ── stored media ────────────────────────────────────────────────────────────
test('an upload is stored as it was sent, and served from its address', async () => {
  const size = 3 * MB + 5;
  const r = await send(MEDIA, size, { headers: { 'x-filename': encodeURIComponent('résumé.txt') } });
  assert.equal(r.status, 200, r.text);
  const { data } = JSON.parse(r.text);
  assert.equal(data.byteSize, size);
  assert.match(data.file, /^[0-9a-f-]{36}\.txt$/);

  const [row] = await query('SELECT file, orig_name, mime, byte_size::int AS size, sha256 FROM drip.media');
  assert.deepEqual(row, { file: data.file, orig_name: 'résumé.txt', mime: 'text/plain', size, sha256: sha256Of(size, 1) });

  const served = await realFetch(`${base}/media/${data.file}`);
  assert.equal(served.status, 200);
  assert.equal(createHash('sha256').update(Buffer.from(await served.arrayBuffer())).digest('hex'), row.sha256);
  assert.deepEqual(await unfinished(), []);
});

test('several large uploads at once do not add up in memory', async () => {
  const point = await meeting(3);
  const answers = await Promise.all([1, 2, 3].map((first) => (
    send(MEDIA, 25 * MB, { first, beforeEnd: point.arrive }))));
  for (const r of answers) assert.equal(r.status, 200, r.text);
  assert.equal((await stored()).length, 3);
  assert.ok(point.held < 20, `${point.held} MB held for 75 MB of uploads`);
});

test('the same file again, or a file that is refused, leaves nothing behind', async () => {
  const first = JSON.parse((await send(MEDIA, 2 * MB)).text);
  const again = JSON.parse((await send(MEDIA, 2 * MB)).text);
  assert.equal(again.data.url, first.data.url);
  assert.equal(again.data.deduped, true);

  const wrongType = await send(MEDIA, 2 * MB, { headers: { 'content-type': 'application/zip' } });
  assert.equal(wrongType.status, 400);
  assert.match(JSON.parse(wrongType.text).error, /Unsupported format/);
  const empty = await send(MEDIA, 0);
  assert.equal(empty.status, 400);
  assert.match(JSON.parse(empty.text).error, /empty/);

  assert.deepEqual(await stored(), [first.data.file]);
  assert.deepEqual(await unfinished(), []);
});

test('a body over 110 MB is refused with a reason, and leaves nothing behind', async () => {
  for (const route of [MEDIA, EXAMPLE]) {
    const r = await send(route, 111 * MB);
    assert.equal(r.status, 413, route);
    assert.deepEqual(JSON.parse(r.text), { ok: false, error: 'The file is too large' });
  }
  assert.deepEqual(await stored(), []);
  assert.deepEqual(await unfinished(), []);
  assert.equal(graph.got, null);
});

/** An upload that sends its first piece and then nothing. */
async function halfway(route) {
  const socket = net.connect(server.address().port, '127.0.0.1');
  socket.write(`POST ${route} HTTP/1.1\r\nHost: engine.test\r\nCookie: ${COOKIE}\r\n`
    + `Content-Type: text/plain\r\nContent-Length: ${10 * MB}\r\n\r\n`);
  await new Promise((resolve) => socket.write(PIECE, resolve));
  return socket;
}

test('an upload that stops in the middle holds up no other, and leaves nothing behind', async () => {
  for (const route of [MEDIA, EXAMPLE]) {
    const socket = await halfway(route);
    assert.equal((await send(MEDIA, 1000)).status, 200);
    socket.destroy();
    assert.deepEqual(await unfinished(), [], route);
    assert.equal((await realFetch(`${base}/drip-api/health`)).status, 200);
  }
  assert.equal((await stored()).length, 1, 'only the file that arrived whole');
});

test('five uploads of an account may wait together; another account is not held up by them', async () => {
  const sockets = await Promise.all([MEDIA, MEDIA, MEDIA, EXAMPLE, EXAMPLE].map(halfway));
  try {
    assert.equal((await unfinished(5)).length, 5);
    for (const route of [MEDIA, EXAMPLE]) {
      const r = await send(route, 2 * MB);
      assert.equal(r.status, 429, route);
      assert.match(JSON.parse(r.text).error, /Too many uploads at once/);
    }
    assert.equal((await send(MEDIA.replace(ACCT, OTHER), 1000)).status, 200);

    sockets.pop().destroy();                      // one that ends gives its place to the next
    assert.equal((await unfinished(4)).length, 4);
    assert.equal((await send(MEDIA, 1000, { first: 2 })).status, 200);
  } finally {
    for (const socket of sockets) socket.destroy();
  }
  assert.deepEqual(await unfinished(), []);
});

test('an upload that could take the last free gigabyte is refused, and nothing is stored', async () => {
  const { statfs } = fs.promises;
  let free = 1024 * MB + 110 * MB - 1;
  fs.promises.statfs = async () => ({ bsize: 1, bavail: free });
  try {
    for (const route of [MEDIA, EXAMPLE]) {
      const r = await send(route, 1000);
      assert.equal(r.status, 507, route);
      assert.match(JSON.parse(r.text).error, /no room on the server/);
    }
    assert.deepEqual(await stored(), []);
    free += 1;
    assert.equal((await send(MEDIA, 1000)).status, 200);

    fs.promises.statfs = async () => { throw new Error('ENOSYS'); };   // not every file system can say
    assert.equal((await send(MEDIA, 1000, { first: 2 })).status, 200);
  } finally {
    fs.promises.statfs = statfs;
  }
  assert.deepEqual(await unfinished(), []);
});

test('a full disk is an answer too, and leaves nothing behind', async () => {
  const { open } = fs.promises;
  fs.promises.open = async (...args) => {
    const file = await open(...args);
    file.appendFile = async () => { throw new Error('ENOSPC: no space left on device'); };
    return file;
  };
  try {
    const r = await send(MEDIA, 2 * MB);
    assert.equal(r.status, 500);
    assert.deepEqual(JSON.parse(r.text), { ok: false, error: 'Upload failed' });
  } finally {
    fs.promises.open = open;
  }
  assert.deepEqual(await stored(), []);
  assert.deepEqual(await unfinished(), []);
});

test('a file that is still being received cannot be fetched', async () => {
  fs.mkdirSync(path.join(mediaDir, '.incoming'), { recursive: true });
  fs.writeFileSync(path.join(mediaDir, '.incoming', 'half'), 'half a file');
  const r = await realFetch(`${base}/media/.incoming/half`);
  fs.rmSync(path.join(mediaDir, '.incoming', 'half'));
  assert.equal(r.status, 404);
});

test('what a stopped engine left unfinished is removed at the next start; stored files stay', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cwpt-upload-'));
  try {
    fs.mkdirSync(path.join(dir, '.incoming'));
    fs.writeFileSync(path.join(dir, '.incoming', 'half'), 'half a file');
    fs.writeFileSync(path.join(dir, 'whole.pdf'), 'a whole file');
    engine(dir);
    assert.deepEqual(fs.readdirSync(dir), ['whole.pdf']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a body that was already read as JSON is an empty file, not a request without an end', async () => {
  for (const route of [MEDIA, EXAMPLE]) {
    const r = await realFetch(`${base}${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: COOKIE },
      body: '{"a":1}',
      signal: AbortSignal.timeout(3000),
    });
    assert.equal(r.status, 400, route);
    assert.match((await r.json()).error, /empty/);
  }
});

test('a compressed body is refused: what is stored is what will be served', async () => {
  const r = await send(MEDIA, 100, { headers: { 'content-encoding': 'br' } });
  assert.equal(r.status, 415);
  assert.equal(JSON.parse(r.text).ok, false);
  assert.deepEqual(await stored(), []);
});

// ── template examples ───────────────────────────────────────────────────────
test('a template example reaches the Graph API whole, with its length, and is not kept', async () => {
  const size = 2 * MB + 3;
  const r = await send(EXAMPLE, size, { headers: { 'content-type': 'application/pdf' } });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(JSON.parse(r.text), { ok: true, data: { handle: 'HANDLE' } });
  assert.match(graph.session, new RegExp(`file_length=${size}&file_type=application%2Fpdf`));
  assert.equal(graph.got.size, size);
  assert.equal(graph.got.sha256, sha256Of(size, 1));
  assert.equal(graph.got.headers['content-length'], String(size));
  assert.equal(graph.got.headers['transfer-encoding'], undefined);
  assert.equal(graph.got.headers.file_offset, '0');
  assert.match(graph.got.headers.authorization, /^OAuth /);
  assert.deepEqual(await stored(), []);
  assert.deepEqual(await unfinished(), []);
});

test('several large template examples at once do not add up in memory', async () => {
  const point = await meeting(3);
  graph.beforeAnswer = point.arrive;
  const answers = await Promise.all([1, 2, 3].map((first) => send(EXAMPLE, 25 * MB, { first })));
  for (const r of answers) assert.equal(r.status, 200, r.text);
  assert.ok(point.held < 20, `${point.held} MB held for 75 MB of uploads`);
  assert.deepEqual(await unfinished(), []);
});

// ── warming ─────────────────────────────────────────────────────────────────
test('warming reads the file to its end without holding it', async () => {
  const size = 75 * MB;
  const point = await meeting(1);
  let requests = 0;
  const cdn = await listen((_req, res) => {
    requests += 1;
    res.writeHead(200, { 'content-length': size, 'cf-cache-status': requests > 1 ? 'HIT' : 'MISS' });
    pipeline(Readable.from(bytes(size, 1, requests > 1 ? null : point.arrive)), res, () => {});
  });
  try {
    assert.equal(await warmMediaUrl(`http://127.0.0.1:${cdn.address().port}/card.pdf`), true);
    assert.equal(requests, 2, 'the first request fills the cache, the second one finds it there');
    assert.ok(point.held < 20, `${point.held} MB held for a file of 75 MB`);
  } finally {
    await close(cdn);
  }
});
