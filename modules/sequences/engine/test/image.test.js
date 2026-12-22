/**
 * image.test.js — what the Dockerfile sets for the running engine.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');

test('the image runs in production mode', () => {
  assert.match(dockerfile, /^ENV NODE_ENV=production$/m);
});

test('the setting comes after the dependencies, so it does not refresh them', () => {
  // The image installs from package.json alone. A line above the install would drop the cached
  // layer, and a rebuild would then pick up whatever the registry offers that day.
  assert.ok(dockerfile.indexOf('ENV NODE_ENV=production') > dockerfile.indexOf('RUN npm install'));
});
