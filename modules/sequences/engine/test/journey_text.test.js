/**
 * journey_text.test.js — the text patterns of a flow take time in proportion to the text.
 *
 * Every account shares one process, so a long text in one flow must not hold up the others.
 *
 * Run: node --test test/journey_text.test.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderText, validateAnswer } from '../src/journeys.js';

// Generous on purpose: in proportion to the text this is a fraction of a millisecond.
const LIMIT_MS = 250;
function quick(fn) {
  const from = performance.now();
  const result = fn();
  const took = performance.now() - from;
  assert.ok(took < LIMIT_MS, `took ${Math.round(took)} ms`);
  return result;
}

test('renderText: a placeholder that is never closed stays as it was written', () => {
  const text = `{{${' '.repeat(800)}`;
  assert.equal(quick(() => renderText(text)), text);
});

test('renderText: opening braces alone stay as they were written', () => {
  const text = '{'.repeat(50_000);
  assert.equal(quick(() => renderText(text)), text);
});

test('renderText: the same placeholders as before', () => {
  const ctx = { contact: { name: 'Dana', custom_attributes: { city: 'Haifa' } }, answers: { size: 'L' } };
  assert.equal(renderText('{{name}} {{ name }} {{\n name\t}}', ctx), 'Dana Dana Dana');
  assert.equal(renderText('{{city}}/{{answers.size}}/{{size}}/{{none}}/{{ }}', ctx), 'Haifa/L/L//');
  assert.equal(renderText('{{}} {name} {{name}', ctx), '{{}} {name} {{name}');
});

test('email answer: a long text that is no address is refused at once', () => {
  assert.equal(quick(() => validateAnswer('email', `a@${'.'.repeat(16_000)} x`)), false);
});

test('email answer: the same addresses as before', () => {
  for (const ok of ['a@b.co', ' dana.levi+shop@mail.example.co.il ', `${'a'.repeat(64)}@${'b'.repeat(60)}.example`]) {
    assert.equal(validateAnswer('email', ok), true, ok);
  }
  for (const no of ['', 'dana', 'dana@', 'dana@mail', 'dana@mail.c', 'my mail is a@b.co', 'a@@b.co']) {
    assert.equal(validateAnswer('email', no), false, no);
  }
});
