import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Cursor, CursorError, Page } from '../src/pagination.js';

test('Cursor: encode/decode round trip, opaque base64url, shape check', () => {
  const c = Cursor.encode({ at: 1700000000000, id: 'evt_1' });
  assert.match(c, /^[A-Za-z0-9_-]+$/);
  assert.deepEqual(Cursor.decode(c), { at: 1700000000000, id: 'evt_1' });
  const isPos = (/** @type {Record<string, unknown>} */ p) => typeof p.at === 'number' && typeof p.id === 'string';
  assert.deepEqual(Cursor.decode(c, /** @type {any} */ (isPos)), { at: 1700000000000, id: 'evt_1' });
  for (const bad of ['', 'not base64!', Buffer.from('[1,2]').toString('base64url'), Buffer.from('"x"').toString('base64url'), Buffer.from('{').toString('base64url'), 'a'.repeat(Cursor.MAX_LENGTH + 1)]) {
    assert.throws(() => Cursor.decode(bad), (e) => e instanceof CursorError && e.code === 'INVALID_CURSOR' && e.statusCode === 400 && !('httpStatus' in e), JSON.stringify(bad.slice(0, 20)));
  }
  assert.throws(() => Cursor.decode(Cursor.encode({ at: 'nope' }), /** @type {any} */ (isPos)), CursorError, 'the shape check applies');
});

test('Cursor: default limit is 2048 characters; maxLength overrides it per call', () => {
  assert.equal(Cursor.MAX_LENGTH, 2048);
  // A position whose encoded form is exactly `n` characters (base64url without padding).
  const exact = (/** @type {number} */ n) => {
    for (let pad = 0; pad < 4000; pad++) {
      const c = Cursor.encode({ k: 'x'.repeat(pad) });
      if (c.length === n) return c;
    }
    throw new Error(`no cursor of length ${n}`);
  };
  const at2048 = exact(2048);
  assert.equal(at2048.length, 2048);
  assert.equal(/** @type {{ k: string }} */ (Cursor.decode(at2048)).k.length > 1500, true, '2048 characters are accepted');
  const over = `${at2048}A`;
  assert.equal(over.length, 2049);
  assert.throws(() => Cursor.decode(over), (e) => e instanceof CursorError && e.code === 'INVALID_CURSOR', '2049 characters are refused before decoding');
  const c100 = exact(100);
  assert.doesNotThrow(() => Cursor.decode(c100, undefined, { maxLength: 100 }), 'a tighter per-call limit accepts up to its bound');
  assert.throws(() => Cursor.decode(c100, undefined, { maxLength: 99 }), CursorError, 'a tighter per-call limit refuses past its bound');
  const long = exact(3000);
  assert.throws(() => Cursor.decode(long), CursorError, 'past the default');
  assert.equal(/** @type {{ k: string }} */ (Cursor.decode(long, undefined, { maxLength: 3000 })).k.length > 2000, true, 'a looser per-call limit accepts a longer position');
});

test('Page.of: limit + 1 rows mean another page; the extra row is dropped and the cursor points after the last item', () => {
  const rows = [{ id: 'a', at: 3 }, { id: 'b', at: 2 }, { id: 'c', at: 1 }];
  const full = Page.of(rows, 2, (r) => ({ at: r.at, id: r.id }));
  assert.deepEqual(full.items.map((r) => r.id), ['a', 'b']);
  assert.deepEqual(Cursor.decode(/** @type {string} */ (full.nextCursor)), { at: 2, id: 'b' });
  assert.deepEqual(Page.of(rows, 3, (r) => ({ id: r.id })), { items: rows, nextCursor: null }, 'exactly limit rows: last page');
  assert.deepEqual(Page.of([], 10, (r) => ({ id: /** @type {any} */ (r).id })), { items: [], nextCursor: null });
});

test('Page.limit: fallback when absent, bounds enforced', () => {
  assert.equal(Page.limit(undefined, { fallback: 50, max: 200 }), 50);
  assert.equal(Page.limit('', { fallback: 50, max: 200 }), 50);
  assert.equal(Page.limit('25', { fallback: 50, max: 200 }), 25);
  assert.equal(Page.limit(200, { fallback: 50, max: 200 }), 200);
  for (const bad of ['0', '201', '1.5', 'x', -1]) assert.throws(() => Page.limit(bad, { fallback: 50, max: 200 }), RangeError, String(bad));
});
