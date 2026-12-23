/**
 * upload.js — receives the raw body of an upload into a file on the media volume.
 *
 * Piece by piece: a document may weigh 100 MB and the engine runs in a small container, so what
 * an upload takes in memory must depend neither on its size nor on how many arrive together.
 *
 * The file waits in a dot folder, which the /media route does not serve, until its own route
 * renames it into place. The folder sits inside the media folder: the rename stays on one volume.
 */
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, promises as fs } from 'node:fs';
import path from 'node:path';

const LIMIT = 110 * 1024 * 1024;
const AT_ONCE = 5;                   // uploads of one account that may be in the air together
const KEEP_FREE = 1024 * 1024 * 1024;   // what stays free on the disk, whatever arrives

export const incomingDir = (mediaDir) => path.join(mediaDir, '.incoming');

const refusal = (status, message, reasonHe) => Object.assign(new Error(message), { status, reasonHe });

// account → how many of its uploads wait in the folder now. The database of the whole Chatwoot often
// shares this disk, so every upload in the air is counted as if it will grow to the limit.
const waiting = new Map();

function leavePlace(account) {
  const left = waiting.get(account) - 1;
  if (left) waiting.set(account, left); else waiting.delete(account);
}

async function takePlace(account, dir) {
  const mine = waiting.get(account) || 0;
  if (mine >= AT_ONCE) {
    throw refusal(429, 'Too many uploads at once. Try again in a minute', 'יותר מדי העלאות במקביל, אפשר לנסות שוב בעוד דקה');
  }
  waiting.set(account, mine + 1);   // before the wait below: two that arrive together count each other
  const all = [...waiting.values()].reduce((sum, n) => sum + n, 0);
  const disk = await fs.statfs(dir).catch(() => null);   // a file system that cannot say is not full
  if (disk && disk.bavail * disk.bsize - all * LIMIT < KEEP_FREE) {
    leavePlace(account);
    throw refusal(507, 'There is no room on the server for this file', 'אין מקום פנוי בשרת לקובץ הזה');
  }
}

/**
 * receiveUpload(req, mediaDir, account) → { file, size, sha256, discard }.
 *
 * The caller calls discard() once it is done; after a rename there is nothing left to discard.
 * When this function throws, the file is already gone. A refusal carries status + reasonHe.
 */
export async function receiveUpload(req, mediaDir, account) {
  // What is stored is what will be served, so a compressed body is not a file we can keep.
  if (String(req.headers['content-encoding'] || 'identity').toLowerCase() !== 'identity') {
    throw refusal(415, 'A compressed upload is not supported', 'העלאה דחוסה אינה נתמכת');
  }
  await fs.mkdir(incomingDir(mediaDir), { recursive: true });
  await takePlace(account, incomingDir(mediaDir));
  const file = path.join(incomingDir(mediaDir), randomUUID());
  let placed = true;
  const discard = async () => {
    if (placed) { placed = false; leavePlace(account); }
    await fs.rm(file, { force: true });
  };
  const hash = createHash('sha256');
  let size = 0;
  let failure = null;
  try {
    const out = await fs.open(file, 'wx');
    try {
      for await (const piece of req) {
        size += piece.length;
        if (size > LIMIT) failure ??= refusal(413, 'The file is too large', 'הקובץ גדול מדי');
        // Keep reading after a failure: a browser shows the answer only once it has sent it all.
        if (failure) continue;
        hash.update(piece);
        await out.appendFile(piece).catch((err) => { failure = err; });
      }
    } finally {
      await out.close();
    }
    if (failure) throw failure;
  } catch (err) {
    await discard();
    throw err;
  }
  return { file, size, sha256: hash.digest('hex'), discard };
}

/** The bytes of a file as a request body. The file is opened only when the first piece is read. */
export async function* bytesOf(file) {
  yield* createReadStream(file);
}
