import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AuditClient, AuditMetrics, AuditOutbox } from '../src/audit-client.js';
import { Database } from '../src/db.js';

const DAY = 86_400_000;
const target = { url: 'http://audit.test', apiKey: 'a'.repeat(40) };
const logger = { warn() {}, error() {} };
class Db extends Database { static MIGRATIONS = ['CREATE TABLE audit_outbox (id TEXT PRIMARY KEY, at INTEGER NOT NULL, payload TEXT NOT NULL, sent_at INTEGER)']; }

/** @param {Database} db @param {(events: any[]) => number} answer Status for a batch. @param {object} [o] */
function client(db, answer, o = {}) {
  const outbox = new AuditOutbox(db, { table: 'audit_outbox', retentionMs: DAY });
  return new AuditClient({ target, outbox, logger, sleep: async () => {}, fetch: async (_u, init) => new Response('{}', { status: answer(JSON.parse(String(init?.body)).events) }), ...o });
}

test('audit outbox: recorded events are rows first; a restart still delivers them with the same ids', async () => {
  const db = new Db(':memory:');
  /** @type {string[]} */ const tried = [];
  const down = client(db, (events) => { tried.push(...events.map((e) => e.id)); return 503; });
  assert.equal(down.record({ action: 'atc-x.a', actor: { type: 'apikey', id: 'shop' } }), true);
  down.record({ action: 'atc-x.b' });
  await down.flush();
  assert.deepEqual([down.pendingCount(), down.stats.recorded], [2, 2]);
  assert.ok(AuditMetrics.lines(down).includes('audit_forward_pending 2'));
  /** @type {any[]} */ const sent = [];
  const up = client(db, (events) => { sent.push(...events); return 200; });
  await up.flush();
  assert.deepEqual(sent.map((e) => e.action), ['atc-x.a', 'atc-x.b']);
  assert.deepEqual(new Set(sent.map((e) => e.id)), new Set(tried));
  assert.ok(sent.every((e) => /^aud_/.test(e.id) && !Number.isNaN(Date.parse(e.at))));
  assert.equal(up.pendingCount(), 0);
});

test('audit outbox: a row exists exactly when the transaction it was written in committed', () => {
  const db = new Db(':memory:');
  const c = client(db, () => 200);
  assert.throws(() => db.transaction(() => { c.record({ action: 'atc-x.a' }); throw new Error('rolled back'); }), /rolled back/);
  assert.equal(c.pendingCount(), 0);
  db.transaction(() => c.record({ action: 'atc-x.a' }));
  assert.equal(c.pendingCount(), 1);
  const off = client(db, () => 200, { target: null });
  assert.equal(off.record({ action: 'atc-x.b' }), false);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM audit_outbox').get()?.n, 1, 'nothing is stored without a target');
});

test('audit outbox: only delivered rows are purged, after the retention; an unserializable event is stored without its meta', () => {
  let now = 100 * DAY;
  const outbox = new AuditOutbox(new Db(':memory:'), { table: 'audit_outbox', retentionMs: DAY, now: () => now });
  /** @type {any} */ const cyclic = {};
  cyclic.self = cyclic;
  outbox.add({ action: 'a', target: { type: 'x', id: /** @type {any} */ (Object.create(null)) }, meta: cyclic });
  outbox.add({ action: 'b' }, now + 5);
  const [a, b] = outbox.pending(10);
  assert.deepEqual([JSON.parse(a.payload), b.at], [{ action: 'a', meta: { metaRefused: 'NOT_SERIALIZABLE' } }, now + 5]);
  outbox.markSent([a.id]);
  assert.equal(outbox.count(), 1);
  now += DAY;
  assert.equal(outbox.purge(), 0);
  now += 1;
  assert.equal(outbox.purge(), 1);
  now += 1000 * DAY;
  assert.deepEqual([outbox.purge(), outbox.count()], [0, 1], 'an undelivered row is never purged');
  assert.throws(() => new AuditOutbox(new Db(':memory:'), { table: 'x; DROP', retentionMs: 1 }), /invalid table name/);
});
