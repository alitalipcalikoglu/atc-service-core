import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Ids } from '../src/ids.js';

test('Ids: the base-36 time part stays 8 characters wide until 2059, so ids of one kind sort as strings', () => {
  const time = (/** @type {string} */ id) => id.slice(4, -16);
  assert.equal(time(Ids.create('exp', Date.UTC(2026, 0, 1))).length, 8);
  assert.equal(time(Ids.create('exp', Ids.TIME36_EIGHT_CHARS_UNTIL - 1)).length, 8);
  assert.equal(new Date(Ids.TIME36_EIGHT_CHARS_UNTIL).toISOString(), '2059-05-25T17:38:27.456Z');
  const nine = Ids.create('exp', Ids.TIME36_EIGHT_CHARS_UNTIL);
  assert.equal(time(nine).length, 9, 'after that a ninth character appears');
  assert.ok(Ids.ANY.test(nine) && Ids.is('exp', nine), 'the pattern already allows it');
  const a = Ids.create('exp', 1_700_000_000_000);
  const b = Ids.create('exp', 1_700_000_000_001);
  assert.ok(a < b, 'string order follows creation order');
});
