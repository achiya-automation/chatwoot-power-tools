/**
 * guards.js — how a request is read, how a key is compared, and what a failed handler answers.
 *
 * Express 4 does not look at the promise an async handler returns, so a failure in one never
 * reaches the error middleware by itself. Every async handler is registered through guarded(),
 * and answerError() is the last middleware of the app.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { STATUS_CODES } from 'node:http';

/**
 * guarded(handler) → the same handler, with every throw and rejection sent to next(err).
 * Always as an Error: next() with an empty value means "go on to the next handler", and a
 * failure inside the auth gate must never be read as that.
 */
export const guarded = (handler) => (req, res, next) =>
  new Promise((resolve) => { resolve(handler(req, res, next)); })
    .catch((err) => next(err instanceof Error ? err : new Error('request handler failed')));

/** A query parameter is text, or it is absent. A repeated one arrives as an array: absent. */
export const queryText = (value) => (typeof value === 'string' ? value : '');

/** A numeric id out of the query string; 0 when it is absent or not a number. */
export const queryId = (value) => parseInt(queryText(value), 10) || 0;

const isKey = (value) => (typeof value === 'string' || Buffer.isBuffer(value)) && value.length > 0;
const digest = (value) => createHash('sha256').update(value).digest();

/**
 * sameSecret(got, expected) → boolean, in constant time.
 *
 * timingSafeEqual wants two sides of one length. Two digests always have the same length, so
 * there is nothing to check first and nothing that can throw.
 */
export const sameSecret = (got, expected) =>
  isKey(got) && isKey(expected) && timingSafeEqual(digest(got), digest(expected));

/**
 * The last middleware: an answer for whatever no route answered itself.
 *
 * A refusal by express or by a body parser (bad JSON, too large, a broken path) keeps its 4xx
 * status with the standard name of that status; anything else is a 500. The reason goes to the
 * log, never to the caller, and the log line names the route pattern and not the address: a
 * path here may carry a key.
 */
export function answerError(err, req, res, next) {
  if (res.headersSent) return next(err); // half an answer is out already → express closes the connection
  const refused = Number.isInteger(err?.status) && err.status >= 400 && err.status < 500;
  const status = refused ? err.status : 500;
  if (!refused) {
    console.error(`[drip-api] ${req.method} ${req.route?.path || ''} failed:`, err?.message);
  }
  if (refused && err.headers) res.set(err.headers);
  res.set('Cache-Control', 'no-store');
  req.resume();                          // an unread body would hold the connection open
  return res.status(status).json({
    ok: false,
    error: refused ? String(STATUS_CODES[status] || 'refused').toLowerCase() : 'request failed',
  });
}
