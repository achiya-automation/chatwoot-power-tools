/**
 * stored_file.test.js — a stored file goes to Chatwoot from the disk, never through memory whole.
 *
 * A flow may send the same video or document to many customers at the same moment, and the engine
 * runs in a small container: what a message takes in memory must not depend on the size of its file.
 *
 * No database. Chatwoot is a server of the test, over loopback.
 *
 * Run: node --test test/stored_file.test.js
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import v8 from 'node:v8';
import vm from 'node:vm';
import { makeClient } from '../src/chatwoot.js';

const MB = 1024 * 1024;
const CARD = Buffer.alloc(2 * MB + 3, 'price list ');
const TEMPLATE = {
  name: 'price_list',
  language: 'he',
  components: [{ type: 'HEADER', format: 'DOCUMENT' }, { type: 'BODY', text: 'שלום {{1}}' }],
};

const mediaDirBefore = process.env.MEDIA_DIR;
let mediaDir;
let server;
let client;
let received;       // the messages that Chatwoot got
let keepBytes;      // false: count the bytes of a message and drop them
let beforeAnswer;

before(async () => {
  mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cwpt-stored-'));
  process.env.MEDIA_DIR = mediaDir;
  fs.writeFileSync(path.join(mediaDir, 'card.pdf'), CARD);
  server = http.createServer((req, res) => {
    const kept = [];
    let size = 0;
    req.on('data', (piece) => { size += piece.length; if (keepBytes) kept.push(piece); });
    req.on('end', async () => {
      received.push({ url: req.url, headers: req.headers, size, body: Buffer.concat(kept) });
      await beforeAnswer?.();
      res.setHeader('content-type', 'application/json');
      res.end('{"id":77}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  client = makeClient({
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    token: 'test-token',
    accountId: 1,
    reads: { loadTemplates: async () => [TEMPLATE] },
  });
});
after(async () => {
  if (mediaDirBefore === undefined) delete process.env.MEDIA_DIR;
  else process.env.MEDIA_DIR = mediaDirBefore;
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(mediaDir, { recursive: true, force: true });
});
beforeEach(() => {
  received = [];
  keepBytes = true;
  beforeAnswer = null;
});

const at = (name) => `https://engine.example/media/${name}`;
const sendBy = {
  sendMedia: (mediaUrl) => client.sendMedia(5, { content: 'שלום דנה', mediaUrl }),
  sendFreeform: (mediaUrl) => client.sendFreeform(5, { name: 'price_list', language: 'he', params: ['דנה'], mediaUrl }),
};

for (const [name, send] of Object.entries(sendBy)) {
  test(`${name}: the stored file arrives whole, next to the text`, async () => {
    assert.deepEqual(await send(at('card.pdf?v=2')), { id: 77, content: 'שלום דנה' });

    assert.equal(received.length, 1);
    const [{ url, headers, size, body }] = received;
    assert.equal(url, '/api/v1/accounts/1/conversations/5/messages');
    assert.equal(headers.api_access_token, 'test-token');
    assert.equal(headers['content-length'], String(size), 'sent with its length, not in chunks');
    const form = await new Response(body, { headers: { 'content-type': headers['content-type'] } }).formData();
    assert.deepEqual([...form.keys()], ['content', 'attachments[]']);
    assert.equal(form.get('content'), 'שלום דנה');
    const file = form.get('attachments[]');
    assert.equal(file.name, 'card.pdf');
    assert.equal(file.type, 'application/octet-stream');
    assert.ok(CARD.equals(Buffer.from(await file.arrayBuffer())), 'the bytes are the bytes of the file');
  });

  test(`${name}: without the file, the text still goes out`, async () => {
    // the second address names no file at all, only the folder
    for (const mediaUrl of [at('gone.pdf'), at('')]) {
      received = [];
      assert.deepEqual(await send(mediaUrl), { id: 77, content: 'שלום דנה' });
      assert.equal(received.length, 1);
      assert.match(received[0].headers['content-type'], /^application\/json/);
      assert.deepEqual(JSON.parse(received[0].body), { content: 'שלום דנה' });
    }
  });
}

// Garbage is collected first, so this is what the buffers of the process really hold.
v8.setFlagsFromString('--expose-gc');
const collectGarbage = vm.runInNewContext('gc');
async function buffers() {
  for (let i = 0; i < 3; i++) {
    collectGarbage();
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return process.memoryUsage().arrayBuffers;
}

test('the same large file to several customers at once does not add up in memory', async () => {
  fs.closeSync(fs.openSync(path.join(mediaDir, 'film.mp4'), 'w'));
  fs.truncateSync(path.join(mediaDir, 'film.mp4'), 25 * MB);
  keepBytes = false;
  const atRest = await buffers();

  // Nobody gets an answer until all three files have arrived: the worst moment.
  let held;
  let answer;
  const measured = new Promise((resolve) => { answer = resolve; });
  beforeAnswer = async () => {
    if (received.length === 3) {
      held = Math.round((await buffers() - atRest) / MB);
      answer();
    }
    await measured;
  };
  await Promise.all([1, 2, 3].map(() => sendBy.sendMedia(at('film.mp4'))));

  assert.deepEqual(received.map((message) => Math.floor(message.size / MB)), [25, 25, 25]);
  assert.ok(held < 20, `${held} MB held for 75 MB of files`);
});
