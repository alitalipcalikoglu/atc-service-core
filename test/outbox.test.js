import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Database } from '../src/db.js';
import { CursorError } from '../src/pagination.js';
import { Outbox } from '../src/outbox.js';

const TABLE = `CREATE TABLE outbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL, created_at INTEGER NOT NULL,
  next_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, sent_at INTEGER, last_error TEXT, dead_at INTEGER)`;
class Db extends Database { static MIGRATIONS = [TABLE]; }
class SubjectDb extends Database { static MIGRATIONS = [TABLE, 'ALTER TABLE outbox ADD COLUMN subject TEXT']; }

/** An outbox on a manual clock, with a client that records what it accepts and refuses what `refuse` names. @param {Partial<ConstructorParameters<typeof Outbox>[1]>} [o] @param {Database} [db] */
function setup(o = {}, db = new Db(':memory:')) {
  const clock = { t: 1_000_000 };
  /** @type {{ key: string, type: string, data: any }[]} */ const sent = [];
  /** @type {string[]} */ const log = [];
  const state = { refuse: (/** @type {{ key: string, type: string, data: any }} */ _e) => false };
  const client = { send: async (/** @type {any} */ e) => { if (state.refuse(e)) throw new Error('atc-webhook-out responded 503'); sent.push(e); } };
  const logger = { warn: (/** @type {object} */ _o, /** @type {string} */ m) => { log.push(`warn ${m}`); }, error: (/** @type {object} */ _o, /** @type {string} */ m) => { log.push(`error ${m}`); } };
  return { db, clock, sent, log, state, client, outbox: new Outbox(db, { source: 'atc-x', now: () => clock.t, logger, ...o }) };
}

test('outbox: oldest first with a stable key; a failure ends the pass, backs off without blocking later events, and the last attempt is final', async () => {
  /** @type {any[]} */ const dead = [];
  const { outbox, clock, sent, log, state, client } = setup({ onDead: (e) => dead.push(e) });
  outbox.add('file.created', { id: 'a' });
  outbox.add('file.deleted', { id: 'a' });
  assert.equal(await outbox.publishDue(client), 2);
  assert.deepEqual(sent.map(({ type, data }) => ({ type, data })), [{ type: 'file.created', data: { id: 'a' } }, { type: 'file.deleted', data: { id: 'a' } }]);
  for (const e of sent) assert.match(e.key, /^atc-x:[0-9a-f-]{36}$/);
  assert.deepEqual(outbox.stats(), { pending: 0, dead: 0 });

  state.refuse = () => true;
  outbox.add('c', {});
  outbox.add('d', {});
  assert.equal(await outbox.publishDue(client), 0, 'the pass ends at the first failure');
  const [c, d] = outbox.due(clock.t + 1_000);
  assert.deepEqual([c.attempts, c.next_at, c.last_error, d.attempts], [1, clock.t + 1_000, 'atc-webhook-out responded 503', 0]);
  assert.deepEqual(outbox.due().map((e) => e.type), ['d'], 'the failed event waits, the next one is due');
  state.refuse = (e) => e.type === 'c';
  assert.equal(await outbox.publishDue(client), 1);
  for (let i = 1; i < Outbox.MAX_ATTEMPTS; i++) { clock.t += Outbox.BACKOFF_CAP_MS; await outbox.publishDue(client); }
  assert.deepEqual(outbox.stats(), { pending: 0, dead: 1 });
  assert.deepEqual(dead, [{ seq: 3, type: 'c', attempts: 20, error: 'atc-webhook-out responded 503' }], 'announced once');
  assert.deepEqual([log.length, log.at(-1)], [20, 'error outbox event gave up after the last attempt']);
  clock.t += Outbox.BACKOFF_CAP_MS;
  assert.equal(await outbox.publishDue(client), 0, 'a dead event is not tried again');
  outbox.db.close();
});

test('outbox: with bySubject the events of one subject stay in order through a retry while others go on', async () => {
  const { outbox, clock, sent, state, client } = setup({ bySubject: true, maxAttempts: 2 }, new SubjectDb(':memory:'));
  for (const [type, subject] of [['a1', 'a'], ['b1', 'b'], ['a2', 'a'], ['none', null]]) outbox.add(String(type), {}, { subject });
  state.refuse = (e) => e.type === 'a1';
  await outbox.publishDue(client);
  await outbox.publishDue(client);
  assert.deepEqual(sent.map((e) => e.type), ['b1', 'none'], 'a2 waits behind a1');
  clock.t += 1_000;
  await outbox.publishDue(client);
  assert.deepEqual(outbox.stats(), { pending: 1, dead: 1 }, 'maxAttempts is the service\'s');
  await outbox.publishDue(client);
  assert.deepEqual(sent.map((e) => e.type), ['b1', 'none', 'a2'], 'a dead event blocks nothing');
});

test('outbox: dead events are listed newest first in pages, requeued by seq or all with the same key, and pruned like delivered ones', async () => {
  const { outbox, clock, sent, state, client } = setup({ maxAttempts: 1 });
  state.refuse = () => true;
  for (const type of ['a', 'b', 'c']) outbox.add(type, {});
  for (let i = 0; i < 3; i++) await outbox.publishDue(client);
  outbox.add('alive', {});
  const page = outbox.listDead({ limit: 2 });
  assert.deepEqual(page.items.map((e) => e.seq), [3, 2]);
  const rest = outbox.listDead({ limit: 2, cursor: String(page.nextCursor) });
  assert.deepEqual([rest.items.map((e) => e.seq), rest.nextCursor], [[1], null]);
  assert.throws(() => outbox.listDead({ limit: 2, cursor: 'nope' }), CursorError);

  const keyOf = Object.fromEntries([...page.items, ...rest.items, ...outbox.due()].map((e) => [e.seq, `atc-x:${e.event_id}`]));
  assert.equal(outbox.requeueDead({ seqs: [2, 4, 999] }), 1, 'only dead ones');
  state.refuse = () => false;
  assert.equal(await outbox.publishDue(client), 2);
  assert.deepEqual(sent.map((e) => e.key), [keyOf[2], keyOf[4]]);
  assert.deepEqual([outbox.requeueDead({ all: true }), outbox.requeueDead({ all: true })], [2, 0]);
  assert.deepEqual(outbox.due().map((e) => [e.attempts, e.dead_at]), [[0, null], [0, null]], 'a full new set of attempts');
  state.refuse = () => true;
  for (let i = 0; i < 2; i++) await outbox.publishDue(client);
  outbox.add('waiting', {});
  assert.equal(outbox.prune(clock.t), 0);
  assert.equal(outbox.prune(clock.t + 1), 4, 'two delivered, two dead');
  assert.deepEqual(outbox.stats(), { pending: 1, dead: 0 }, 'one that waits stays, however old');
});

test('outbox: switched off it writes nothing, and what an earlier configuration left is pruned by age', () => {
  const { db, outbox, clock } = setup();
  outbox.add('a', {});
  const off = new Outbox(db, { source: 'atc-x', enabled: false });
  off.add('b', {});
  assert.deepEqual([off.stats().pending, off.prune(clock.t), off.prune(clock.t + 1), off.stats().pending], [1, 0, 1, 0]);
});

test('outbox: an event whose delivery could not be recorded goes out again with its key and is no failed attempt', async () => {
  const { db, outbox, sent, client } = setup({ maxAttempts: 1 });
  outbox.add('a', {});
  db.raw.exec("CREATE TRIGGER locked BEFORE UPDATE OF sent_at ON outbox BEGIN SELECT RAISE(FAIL, 'database is locked'); END");
  await assert.rejects(outbox.publishDue(client), /locked/);
  assert.deepEqual(outbox.stats(), { pending: 1, dead: 0 });
  db.raw.exec('DROP TRIGGER locked');
  await outbox.publishDue(client);
  assert.deepEqual([sent.length, sent[0].key === sent[1].key, outbox.stats().pending], [2, true, 0]);
});

test('outbox: start delivers at once and then on the interval, one pass at a time; stop waits for the one event on its way', async () => {
  const { outbox } = setup();
  for (const type of ['a', 'b', 'c']) outbox.add(type, {});
  /** @type {string[]} */ const started = [];
  let release = () => {};
  const client = { send: (/** @type {any} */ e) => { started.push(e.type); return /** @type {Promise<void>} */ (new Promise((r) => { release = () => r(); })); } };
  outbox.start(client, { intervalMs: 5 });
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(started, ['a'], 'no second pass over the same rows');
  let stopped = false;
  const done = outbox.stop().then(() => { stopped = true; });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(stopped, false);
  release();
  await done;
  assert.deepEqual([started, outbox.stats().pending], [['a'], 2], 'the rest waits for the next start');

  /** @type {string[]} */ const sent = [];
  outbox.start({ send: async (e) => { sent.push(e.type); } }, { intervalMs: 5 });
  await new Promise((r) => setTimeout(r, 20));
  outbox.add('d', {});
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(sent, ['b', 'c', 'd']);
  await outbox.stop();
});

test('outbox: a restored database that hands out the same seq again does not repeat a key', async () => {
  const before = setup();
  before.outbox.add('payment.created', { id: 'p1' });
  await before.outbox.publishDue(before.client);
  const restored = setup(); // the backup was taken before the first event
  restored.outbox.add('payment.succeeded', { id: 'p2' });
  assert.equal(restored.outbox.due()[0].seq, 1, 'the sequence starts over');
  await restored.outbox.publishDue(restored.client);
  assert.notEqual(restored.sent[0].key, before.sent[0].key);
});
