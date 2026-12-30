import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { ConfigError, EnvReader } from '../src/config.js';
import { EventPublisher, WebhookOutClient } from '../src/event-publisher.js';

const target = { url: 'http://hook', apiKey: 'k', timeoutMs: 1000 };
const ok = /** @type {typeof fetch} */ (async () => new Response('{}', { status: 202 }));
const tick = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));

test('events: sent with a unique idempotency key, retried on failure, counted', async () => {
  /** @type {any[]} */ const calls = [];
  let fail = 2;
  const fetchImpl = /** @type {typeof fetch} */ (async (url, init) => {
    calls.push({ url, body: JSON.parse(String(init?.body)), auth: /** @type {any} */ (init?.headers).authorization, key: /** @type {any} */ (init?.headers)['idempotency-key'], redirect: init?.redirect });
    if (fail-- > 0) return new Response('x', { status: 503 });
    return new Response('{}', { status: 202 });
  });
  const p = new EventPublisher({ source: 'atc-x', target, fetchImpl, backoffMs: 1 });
  assert.equal(p.publish('ops.x.y', { a: 1 }), true);
  await p.close(2000);
  assert.equal(calls.length, 3);
  assert.deepEqual([calls[0].url, calls[0].auth, calls[0].body, calls[0].redirect], ['http://hook/v1/events', 'Bearer k', { type: 'ops.x.y', data: { a: 1 } }, 'error']);
  assert.equal(new Set(calls.map((c) => c.key)).size, 1, 'a retry reuses the key');
  assert.match(calls[0].key, /^atc-x:[0-9a-f-]{36}$/);
  assert.deepEqual(p.stats, { published: 1, sent: 1, dropped: 0, failed: 0 });
  assert.equal(p.publish('late'), false, 'closed');
});

test('events: gives up after the retries, drops the oldest waiting event when full, disabled does nothing', async () => {
  /** @type {string[]} */ const seen = [];
  const fetchImpl = /** @type {typeof fetch} */ (async (_url, init) => { seen.push(JSON.parse(String(init?.body)).type); return new Response('x', { status: 500 }); });
  const p = new EventPublisher({ source: 'atc-x', target, fetchImpl, backoffMs: 1, capacity: 2 });
  for (const type of ['a', 'b', 'c', 'd']) p.publish(type);
  assert.match(p.metricLines().join('\n'), /events_publish_enabled 1\n[^]*events_publish_pending 3$/, 'one on its way, two waiting');
  await p.close(2000);
  assert.deepEqual([...new Set(seen)], ['a', 'c', 'd']);
  assert.deepEqual(p.stats, { published: 4, sent: 0, dropped: 1, failed: 3 });
  const off = new EventPublisher({ source: 'atc-x', target: null });
  assert.equal(off.publish('a'), false);
  assert.match(off.metricLines().join('\n'), /events_publish_enabled 0/);
  await off.close();
});

test('events: a queue that overflows while an event is on its way loses no other event', async () => {
  /** @type {string[]} */ const seen = [];
  /** @type {(() => void)[]} */ const answer = [];
  const fetchImpl = /** @type {typeof fetch} */ ((_url, init) => { seen.push(JSON.parse(String(init?.body)).type); return new Promise((r) => { answer.push(() => r(new Response('{}', { status: 202 }))); }); });
  const p = new EventPublisher({ source: 'atc-x', target, fetchImpl, capacity: 2 });
  for (const type of ['a', 'b', 'c', 'd']) p.publish(type); // 'a' is on its way, 'b' is dropped
  for (let i = 0; i < 3; i++) { answer[i]?.(); await tick(5); }
  assert.deepEqual(seen, ['a', 'c', 'd']);
  assert.deepEqual(p.stats, { published: 4, sent: 3, dropped: 1, failed: 0 }, 'every event has one outcome');
});

test('events: persistent counters outlive the publisher, and one that fails costs neither the event nor the process', async () => {
  /** @type {Map<string, number>} */ const rows = new Map();
  const counters = { add: (/** @type {string} */ n) => { rows.set(n, (rows.get(n) ?? 0) + 1); }, get: (/** @type {string} */ n) => rows.get(n) ?? 0 };
  for (let i = 0; i < 2; i++) {
    const p = new EventPublisher({ source: 'atc-x', target, fetchImpl: ok, counters });
    p.publish('a');
    await p.close();
  }
  const again = new EventPublisher({ source: 'atc-x', target, fetchImpl: ok, counters });
  assert.deepEqual(again.stats, { published: 2, sent: 2, dropped: 0, failed: 0 });
  assert.match(again.metricLines().join('\n'), /outcome since the database was created \(/);
  assert.doesNotMatch(new EventPublisher({ source: 'atc-x', target }).metricLines().join('\n'), /database/);

  let sent = 0;
  /** @type {string[]} */ const warned = [];
  const locked = new EventPublisher({ source: 'atc-x', target, fetchImpl: async () => { sent += 1; return new Response('{}'); }, counters: { ...counters, add: () => { throw new Error('database is locked'); } } });
  locked.logger = { warn: (/** @type {any} */ o) => warned.push(o.outcome) };
  assert.equal(locked.publish('a'), true, 'publish never throws');
  assert.equal(locked.publish('b'), true);
  await locked.close();
  assert.equal(sent, 2);
  assert.deepEqual(warned.sort(), ['published', 'published', 'sent', 'sent']);
});

test('events: close ends a backoff at once, and counts and logs what its timeout left behind', async () => {
  let calls = 0;
  const slow = new EventPublisher({ source: 'atc-x', target, backoffMs: 60_000, fetchImpl: async () => new Response('x', { status: ++calls === 1 ? 503 : 202 }) });
  slow.publish('a');
  await tick(20);
  const at = performance.now();
  await slow.close();
  assert.ok(performance.now() - at < 1_000, 'did not wait for the backoff');
  assert.deepEqual(slow.stats, { published: 1, sent: 1, dropped: 0, failed: 0 });

  const hanging = /** @type {typeof fetch} */ ((_url, init) => new Promise((_r, reject) => { init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)); }));
  const stuck = new EventPublisher({ source: 'atc-x', target: { ...target, timeoutMs: 60_000 }, fetchImpl: hanging });
  /** @type {any[]} */ const logs = [];
  stuck.logger = { warn: (/** @type {any} */ o, /** @type {string} */ m) => logs.push([m, o.events]) };
  for (const type of ['a', 'b', 'c']) stuck.publish(type);
  await stuck.close(50);
  assert.deepEqual(stuck.stats, { published: 3, sent: 0, dropped: 2, failed: 1 });
  assert.deepEqual(logs, [['event not published', undefined], ['events not published before the shutdown', 2]]);
});

test('events: a shutdown during a backoff still runs the steps after it', () => {
  const url = (/** @type {string} */ f) => new URL(`../src/${f}`, import.meta.url).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { EventPublisher } from '${url('event-publisher.js')}';
    import { Lifecycle } from '${url('lifecycle.js')}';
    let calls = 0;
    const p = new EventPublisher({ source: 'atc-x', target: { url: 'http://hook', apiKey: 'k', timeoutMs: 1000 }, backoffMs: 60000, fetchImpl: async () => new Response('', { status: ++calls === 1 ? 503 : 202 }) });
    const log = { info() {}, error() {}, fatal() {} };
    const { shutdown } = Lifecycle.install({ forceExitMs: 5000, log, steps: [() => p.close(), () => console.log('audit drained', p.stats.sent)] });
    p.publish('a');
    setTimeout(() => shutdown('test'), 50);
  `], { encoding: 'utf8', timeout: 10_000 });
  assert.deepEqual([child.status, child.stdout.trim()], [0, 'audit drained 1'], child.stderr);
});

test('webhook-out client: WEBHOOK_OUT_* are read together, https only, with the bounds the service sets', () => {
  const read = (/** @type {Record<string,string>} */ env, /** @type {any} */ o = undefined) => WebhookOutClient.parseEnv(new EnvReader(env), o);
  const key = { WEBHOOK_OUT_API_KEY: 'k' };
  assert.equal(read({}), null);
  assert.deepEqual(read({ WEBHOOK_OUT_URL: 'https://h/', ...key }), { url: 'https://h', apiKey: 'k', timeoutMs: 5000 });
  assert.equal(read({ WEBHOOK_OUT_URL: 'http://h/', ...key, ALLOW_INSECURE_URLS: 'true' })?.url, 'http://h');
  assert.throws(() => read({ WEBHOOK_OUT_URL: 'http://h', ...key }), /ALLOW_INSECURE_URLS/, 'plain http needs the local-install exception');
  assert.throws(() => read({ WEBHOOK_OUT_URL: 'ftp://h', ...key }), ConfigError);
  assert.throws(() => read({ WEBHOOK_OUT_URL: 'https://h' }), /must be set together/);
  assert.throws(() => read(key), /must be set together/);
  assert.throws(() => read({ WEBHOOK_OUT_URL: 'https://h', ...key, WEBHOOK_OUT_TIMEOUT_MS: '100' }), /WEBHOOK_OUT_TIMEOUT_MS/);
  const bounds = { timeoutMs: 10_000, maxTimeoutMs: 30_000, minKeyLength: 32 };
  assert.throws(() => read({ WEBHOOK_OUT_URL: 'https://h', ...key }, bounds), /at least 32 characters/);
  const long = { WEBHOOK_OUT_URL: 'https://h', WEBHOOK_OUT_API_KEY: 'k'.repeat(32) };
  assert.equal(read(long, bounds)?.timeoutMs, 10_000);
  assert.throws(() => read({ ...long, WEBHOOK_OUT_TIMEOUT_MS: '30001' }, bounds), /<= 30000/);
});

test('webhook-out client: a refusal says what atc-webhook-out said', async () => {
  const send = (/** @type {Response} */ res) => new WebhookOutClient(target, async () => res).send({ key: 'atc-x:1', type: 'a', data: null });
  await send(new Response(null, { status: 202 }));
  await assert.rejects(send(new Response('{"error":{"message":"no such key"}}', { status: 401 })), { message: 'atc-webhook-out: no such key' });
  await assert.rejects(send(new Response('<html>', { status: 502 })), { message: 'atc-webhook-out responded 502' });
});
