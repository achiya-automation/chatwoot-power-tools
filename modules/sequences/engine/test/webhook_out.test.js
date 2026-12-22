/**
 * webhook_out.test.js — where the webhook of a flow may connect to, and what comes back from it.
 *
 * No database and no internet. Names are answered by the test, and a connection to a public
 * address ends at a server of the test: the address is swapped at the last moment, after every
 * check has seen the real one.
 *
 * Run: node --test test/webhook_out.test.js
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns';
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { assertPublicUrl, executeFrom } from '../src/journeys.js';

const PUBLIC = '8.8.8.8';

// ── names ───────────────────────────────────────────────────────────────────
const names = new Map(); // host → one list of addresses per question; the last one repeats
function resolveName(host) {
  const answers = names.get(host);
  if (!answers) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
  const found = answers.length > 1 ? answers.shift() : answers[0];
  return found.map((address) => ({ address, family: net.isIP(address) }));
}
const lookupPromise = async (host, opts) => (opts?.all ? resolveName(host) : resolveName(host)[0]);
const lookupCallback = (host, opts, done) => {
  let found;
  try { found = resolveName(host); } catch (err) { return process.nextTick(done, err); }
  return opts?.all
    ? process.nextTick(done, null, found)
    : process.nextTick(done, null, found[0].address, found[0].family);
};

// ── connections ─────────────────────────────────────────────────────────────
let swapTo = 0;       // port of the test's server; 0 = connect to the address as it is
const connected = []; // the addresses the socket was given
const realConnect = net.Socket.prototype.connect;
function connect(...args) {
  const list = Array.isArray(args[0]) ? args[0] : args;
  const [options] = list;
  if (!swapTo) return realConnect.apply(this, args);
  const lookup = options.lookup || dns.lookup;
  return realConnect.call(this, {
    ...options,
    port: swapTo,
    lookup: (host, opts, done) => lookup(host, opts, (err, found, family) => {
      if (err) return done(err);
      connected.push(...(opts.all ? found.map((a) => a.address) : [found]));
      return opts.all ? done(null, [{ address: '127.0.0.1', family: 4 }]) : done(null, '127.0.0.1', family);
    }),
  }, list.find((arg) => typeof arg === 'function'));
}

// ── the server on the other side ────────────────────────────────────────────
const received = [];
let respond = (_req, res) => res.end();
const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    received.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
    respond(req, res);
  });
});
let port = 0;

const real = { lookup: dns.lookup, promise: dns.promises.lookup };
before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
  dns.lookup = lookupCallback;
  dns.promises.lookup = lookupPromise;
  net.Socket.prototype.connect = connect;
  syncBuiltinESMExports();
});
after(async () => {
  dns.lookup = real.lookup;
  dns.promises.lookup = real.promise;
  net.Socket.prototype.connect = realConnect;
  syncBuiltinESMExports();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});
beforeEach(() => {
  names.clear();
  names.set('hooks.example', [[PUBLIC]]);
  received.length = 0;
  connected.length = 0;
  swapTo = port;
  respond = (_req, res) => res.end('{"ok":true}');
});

/** Runs a flow of one webhook node → what was stored on the run. */
async function runWebhook(url) {
  const stored = {};
  const query = async (sql, params) => {
    for (const [, column, n] of sql.matchAll(/(\w+) = \$(\d+)/g)) stored[column] = params[n - 1];
    return [];
  };
  await executeFrom(
    {
      query,
      client: { toggleStatus: async () => ({}) },
      reads: { getContact: async () => ({ name: 'Dana' }) },
      log: { error() {} },
    },
    { id: 'run-1', account_id: 1, display_id: 5, answers: { size: 'L' } },
    {
      id: 'flow-1',
      name: 'Orders',
      graph: { nodes: [{ id: 'w', type: 'webhook', data: { url, saveResponseTo: 'reply' } }], edges: [] },
    },
    'w'
  );
  return { status: stored.status, error: stored.last_error, reply: JSON.parse(stored.answers).reply };
}

// ── addresses ───────────────────────────────────────────────────────────────
const RESERVED = {
  'this network': ['0.0.0.0', '0.1.2.3'],
  'private': ['10.0.0.1', '172.16.0.1', '172.31.255.254', '192.168.1.1'],
  'shared, behind a carrier or a mesh': ['100.64.0.1', '100.100.100.100', '100.127.255.254'],
  'loopback': ['127.0.0.1', '127.255.255.254', '::1', '::'],
  'link-local': ['169.254.169.254', 'fe80::1', 'febf::1'],
  'protocol assignments': ['192.0.0.8', '192.88.99.1', '2001::1', '2001:1ff::1', '64:ff9b::a00:1', '64:ff9b:1::1', '100::1'],
  'documentation': ['192.0.2.1', '198.51.100.1', '203.0.113.1', '2001:db8::1', '3fff::1'],
  'benchmarking': ['198.18.0.1', '198.19.255.254'],
  'multicast': ['224.0.0.1', '239.255.255.255', 'ff02::1'],
  'future use and broadcast': ['240.0.0.1', '255.255.255.255'],
  'unique and site local': ['fc00::1', 'fd12:3456::1', 'fec0::1'],
  'IPv4 inside IPv6': ['::ffff:10.0.0.1', '::ffff:a00:1', '::ffff:100.64.0.1', '::ffff:8.8.8.8', '::10.0.0.1', '2002:a00:1::1'],
};
for (const [kind, addresses] of Object.entries(RESERVED)) {
  test(`a webhook does not connect to a reserved address: ${kind}`, async () => {
    for (const address of addresses) {
      const literal = net.isIPv6(address) ? `[${address}]` : address;
      await assert.rejects(assertPublicUrl(`http://${literal}/hook`), undefined, `${address} in the url`);

      names.set('inside.example', [[address]]);
      await assert.rejects(assertPublicUrl('https://inside.example/hook'), /private address/, `a name of ${address}`);
      names.set('inside.example', [[PUBLIC, address]]);
      await assert.rejects(assertPublicUrl('https://inside.example/hook'), /private address/, `${address} among others`);
    }
  });
}

test('the public addresses right next to the reserved ranges are accepted', async () => {
  for (const address of [
    '1.0.0.1', '9.255.255.255', '11.0.0.1', '100.63.255.255', '100.128.0.1', '126.255.255.255', '128.0.0.1',
    '169.253.255.255', '169.255.0.1', '172.15.255.255', '172.32.0.1', '192.0.1.1', '192.0.3.1', '192.88.98.1',
    '192.167.255.255', '192.169.0.1', '198.17.255.255', '198.20.0.1', '198.51.99.1', '203.0.112.1', '223.255.255.255',
    '2001:200::1', '2001:4860:4860::8888', '2606:4700::1111', '2a00:1450:4001::1', '2003::1',
  ]) {
    names.set('outside.example', [[address]]);
    await assert.doesNotReject(assertPublicUrl('https://outside.example/hook'), address);
  }
});

test('the address that was checked is the address the webhook connects to', async () => {
  swapTo = 0;
  for (const later of ['127.0.0.1', '::ffff:127.0.0.1']) {
    names.set('changing.example', [[PUBLIC], [later]]); // public when asked first, inside from then on
    const run = await runWebhook(`http://changing.example:${port}/hook`);
    assert.deepEqual(received, [], `a request reached ${later}`);
    assert.equal(run.status, 'failed');
    assert.match(run.error, /private address/);
  }
});

test('the ports of other services stay closed to a webhook', async () => {
  for (const closed of [22, 25, 465, 587, 6667]) {
    const run = await runWebhook(`http://hooks.example:${closed}/hook`);
    assert.equal(run.status, 'failed', `port ${closed}`);
  }
  assert.deepEqual(received, []);
  for (const open of ['', ':80', ':443', ':3000', ':5678', ':8443']) {
    assert.equal((await runWebhook(`http://hooks.example${open}/hook`)).status, 'done', `port ${open}`);
  }
});

// ── request and answer ──────────────────────────────────────────────────────
test('the webhook posts the run as JSON to the address of the name', async () => {
  const run = await runWebhook('http://hooks.example:8080/new/order?from=flow');
  assert.deepEqual(run, { status: 'done', error: undefined, reply: { ok: true } });
  assert.deepEqual([...new Set(connected)], [PUBLIC]);
  assert.equal(received.length, 1);
  const [{ method, url, headers, body }] = received;
  assert.equal(method, 'POST');
  assert.equal(url, '/new/order?from=flow');
  assert.equal(headers.host, 'hooks.example:8080');
  assert.equal(headers['content-type'], 'application/json');
  assert.equal(headers['content-length'], String(Buffer.byteLength(body)));
  assert.equal(headers['user-agent'], 'node');
  assert.deepEqual(JSON.parse(body), {
    journey: { id: 'flow-1', name: 'Orders' },
    account_id: 1,
    conversation: { display_id: 5 },
    contact: { name: 'Dana' },
    answers: { size: 'L' },
  });
});

test('the answer is stored as JSON, as text, or not at all when it is empty', async () => {
  respond = (_req, res) => res.writeHead(201).end('{"id":7,"name":"דנה"}');
  assert.deepEqual((await runWebhook('http://hooks.example/a')).reply, { id: 7, name: 'דנה' });
  respond = (_req, res) => res.end('accepted');
  assert.equal((await runWebhook('http://hooks.example/b')).reply, 'accepted');
  respond = (_req, res) => res.writeHead(204).end();
  const run = await runWebhook('http://hooks.example/c');
  assert.equal(run.status, 'done');
  assert.equal(run.reply, undefined);
});

test('only the first 8,192 characters of a long answer are stored', async () => {
  respond = (_req, res) => {
    for (let i = 0; i < 40; i++) res.write('א'.repeat(5000));
    res.end('the end');
  };
  assert.equal((await runWebhook('http://hooks.example/long')).reply, 'א'.repeat(8192));
});

test('an answer that is not a success fails the node, and a redirect is not followed', async () => {
  respond = (_req, res) => res.writeHead(503).end('busy');
  const busy = await runWebhook('http://hooks.example/busy');
  assert.equal(busy.status, 'failed');
  assert.match(busy.error, /webhook returned HTTP 503/);

  received.length = 0;
  respond = (_req, res) => res.writeHead(302, { location: `http://127.0.0.1:${port}/inside` }).end();
  assert.equal((await runWebhook('http://hooks.example/moved')).status, 'failed');
  assert.deepEqual(received.map((r) => r.url), ['/moved']);
});

test('a connection that breaks in the middle of the answer fails the node', async () => {
  respond = (_req, res) => {
    res.writeHead(200, { 'content-length': '100' });
    res.write('{"half":');
    setTimeout(() => res.destroy(), 20);
  };
  assert.equal((await runWebhook('http://hooks.example/half')).status, 'failed');
});

test('an answer that switches protocols fails the node instead of leaving it waiting', { timeout: 10_000 }, async () => {
  respond = (_req, res) => res.writeHead(101, { connection: 'Upgrade', upgrade: 'websocket' }).end();
  assert.equal((await runWebhook('http://hooks.example/switch')).status, 'failed');
});

test('an answer that does not end is given up after eight seconds', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const asked = new Promise((resolve) => {
    respond = (_req, res) => { res.write('{"half":'); resolve(); };
  });
  const run = runWebhook('http://hooks.example/slow');
  await asked;
  await once(process, 'x-never', { signal: AbortSignal.timeout(50) }).catch(() => {}); // the first bytes arrive
  t.mock.timers.tick(7_999);
  t.mock.timers.tick(1);
  assert.equal((await run).status, 'failed');
});

test('a name that does not resolve fails the node', async () => {
  const run = await runWebhook('http://nowhere.example/hook');
  assert.equal(run.status, 'failed');
  assert.match(run.error, /does not resolve/);
});

test('an https webhook speaks TLS, never plain HTTP', async () => {
  const run = await runWebhook('https://hooks.example/hook');
  assert.equal(run.status, 'failed'); // the server of the test does not speak TLS
  assert.deepEqual(received, []);
  assert.deepEqual([...new Set(connected)], [PUBLIC]);
});
