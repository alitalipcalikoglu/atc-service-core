import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AuditClient, AuditMetrics } from '../src/audit-client.js';

/** @param {{ status?: number, ok?: boolean, text?: string, throws?: boolean }[]} responses @returns {typeof fetch & { calls: { url: unknown, opts: unknown }[] }} */
function fakeFetch(responses) {
  let i = 0;
  /** @type {{ url: unknown, opts: unknown }[]} */
  const calls = [];
  const fn = async (/** @type {unknown} */ url, /** @type {unknown} */ opts) => {
    calls.push({ url, opts });
    const r = responses[Math.min(i, responses.length - 1)];
    i++;
    if (r.throws) throw new Error('network down');
    return { ok: r.ok ?? ((r.status ?? 200) >= 200 && (r.status ?? 200) < 300), status: r.status ?? 200, text: async () => r.text ?? '' };
  };
  fn.calls = calls;
  return /** @type {any} */ (fn);
}

function nullLogger() {
  return { warn() {}, error() {} };
}

/** In-memory stand-in for a real SQLite outbox table, for testing AuditClient's drain loop in isolation. */
class FakeOutbox {
  constructor() {
    /** @type {{ id: string, at: number, payload: string, sentAt: number|null }[]} */
    this.rows = [];
    this.purgeCalls = 0;
  }

  /** @param {string} id @param {object} event @param {number} [at] */
  insert(id, event, at = Date.now()) {
    this.rows.push({ id, at, payload: JSON.stringify(event), sentAt: null });
  }

  /** @param {number} limit */
  pending(limit) {
    return this.rows.filter((r) => r.sentAt === null).slice(0, limit).map(({ id, at, payload }) => ({ id, at, payload }));
  }

  /** @param {string[]} ids */
  markSent(ids) {
    for (const row of this.rows) if (ids.includes(row.id)) row.sentAt = Date.now();
  }

  purge() {
    this.purgeCalls++;
  }
}

test('AuditClient: disabled (no target) — record/start/flush/close are all safe no-ops', async () => {
  const client = new AuditClient({ target: null, logger: nullLogger() });
  assert.equal(client.enabled, false);
  assert.equal(client.record({ action: 'x.y' }), false);
  client.start();
  await client.flush();
  await client.close();
});

test('AuditClient: record buffers, flush sends a batch, hook records success/denied only', async () => {
  const fetch = fakeFetch([{ status: 200 }]);
  const client = new AuditClient({ target: { url: 'http://audit.test/', apiKey: 'k'.repeat(32) }, logger: nullLogger(), fetch, sleep: async () => {} });
  client.record({ action: 'svc.thing.create' });
  assert.equal(client.buffer.length, 1);
  await client.flush();
  assert.equal(client.buffer.length, 0, 'sent events leave the buffer');
  assert.equal(fetch.calls.length, 1);
  assert.equal(fetch.calls[0].url, 'http://audit.test/v1/events/batch');
  assert.equal(/** @type {any} */ (fetch.calls[0].opts).headers.authorization, `Bearer ${'k'.repeat(32)}`);
});

test('AuditClient: network error and 429 keep the batch for the next flush', async () => {
  for (const answer of [{ throws: true }, { status: 429 }, { status: 503 }]) {
    const retry = new AuditClient({ target: { url: 'http://a.test', apiKey: 'k'.repeat(32) }, logger: nullLogger(), fetch: fakeFetch([answer]), sleep: async () => {} });
    retry.record({ action: 'x' });
    await retry.flush();
    assert.deepEqual([retry.buffer.length, retry.stats.failed, retry.stats.dropped, retry.refusal], [1, 1, 0, null]);
  }
});

test('AuditClient: buffer overflow drops the oldest event', () => {
  const client = new AuditClient({ target: { url: 'http://a.test', apiKey: 'k'.repeat(32) }, logger: nullLogger() });
  AuditClient.MAX_BUFFER = 2;
  try {
    client.record({ action: 'a' });
    client.record({ action: 'b' });
    client.record({ action: 'c' });
    assert.equal(client.buffer.length, 2);
    assert.equal(client.buffer[0].action, 'b', 'oldest ("a") was dropped');
  } finally {
    AuditClient.MAX_BUFFER = 5_000;
  }
});

test('AuditClient.hook: records success under 400, denied on 403, nothing on other errors or when disabled', async () => {
  const client = new AuditClient({ target: { url: 'http://a.test', apiKey: 'k'.repeat(32) }, logger: nullLogger() });
  const hook = /** @type {any} */ (AuditClient.hook(client));
  const cfg = { audit: AuditClient.route('svc.thing.create', () => ({ type: 'thing', id: '1' })) };

  const request = /** @type {any} */ ({ routeOptions: { config: cfg }, id: 'req-1', ip: '1.2.3.4', headers: {}, apiKey: { id: 'caller' } });
  await hook(request, /** @type {any} */ ({ statusCode: 201 }), '{"ok":true}');
  assert.equal(client.buffer.length, 1);
  assert.equal(client.buffer[0].outcome, 'success');
  assert.equal(client.buffer[0].actor?.id, 'caller');

  client.buffer.length = 0;
  await hook(request, /** @type {any} */ ({ statusCode: 403 }), '{}');
  assert.equal(client.buffer[0].outcome, 'denied');

  client.buffer.length = 0;
  await hook(request, /** @type {any} */ ({ statusCode: 500 }), '{}');
  assert.equal(client.buffer.length, 0, 'errors other than 403 are not audited');

  client.buffer.length = 0;
  await hook(/** @type {any} */ ({ routeOptions: {}, id: 'req-2', ip: '1.2.3.4', headers: {} }), /** @type {any} */ ({ statusCode: 200 }), '{}');
  assert.equal(client.buffer.length, 0, 'a route with no config.audit is never audited');
});

test('AuditClient outbox mode: record() is refused — inserting is the caller\'s job', () => {
  const client = new AuditClient({ target: { url: 'http://a.test', apiKey: 'k'.repeat(32) }, logger: nullLogger(), outbox: new FakeOutbox() });
  assert.throws(() => client.record({ action: 'x' }), /not used in outbox mode/);
});

test('AuditClient outbox mode: flush drains pending rows using their own stable id, marks them sent, and purges once per tick', async () => {
  const outbox = new FakeOutbox();
  outbox.insert('id-1', { action: 'atc-auth.user.create', outcome: 'success' }, 1_700_000_000_000);
  outbox.insert('id-2', { action: 'atc-auth.user.login', outcome: 'success' }, 1_700_000_001_000);
  const fetch = fakeFetch([{ status: 200 }]);
  const client = new AuditClient({ target: { url: 'http://a.test', apiKey: 'k'.repeat(32) }, logger: nullLogger(), fetch, sleep: async () => {}, outbox });

  await client.flush();

  assert.equal(fetch.calls.length, 1);
  const body = JSON.parse(/** @type {any} */ (fetch.calls[0].opts).body);
  assert.deepEqual(body.events.map((/** @type {any} */ e) => e.id), ['id-1', 'id-2'], 'the row\'s own stable id is sent, not a freshly generated one');
  assert.equal(body.events[0].at, new Date(1_700_000_000_000).toISOString());
  assert.equal(body.events[0].action, 'atc-auth.user.create');
  assert.equal(outbox.rows.every((r) => r.sentAt !== null), true, 'both rows marked sent after a successful send');
  assert.equal(outbox.purgeCalls, 1);
});

test('AuditClient outbox mode: a failed send leaves rows pending (not marked sent) for the next flush — this is the at-least-once/duplicate-retry path', async () => {
  const outbox = new FakeOutbox();
  outbox.insert('id-1', { action: 'atc-auth.user.create' });
  const client = new AuditClient({ target: { url: 'http://a.test', apiKey: 'k'.repeat(32) }, logger: nullLogger(), fetch: fakeFetch([{ throws: true }]), sleep: async () => {}, outbox });

  await client.flush();
  assert.equal(outbox.rows[0].sentAt, null, 'not marked sent — a real crash-before-ack looks identical to this, and must resend, not lose, the event');

  // A retry after the target recovers uses the exact same row id — this is what makes the
  // resend a safe duplicate on the receiving end (audit's UNIQUE(source, client_id)) rather than a
  // second, distinct event.
  client.fetch = fakeFetch([{ status: 200 }]);
  await client.flush();
  const sentId = /** @type {any} */ (client.fetch).calls[0] === undefined ? null : JSON.parse(/** @type {any} */ (client.fetch).calls[0].opts.body).events[0].id;
  assert.equal(sentId, 'id-1');
  assert.notEqual(outbox.rows[0].sentAt, null);
});

test('AuditClient outbox mode: more pending rows than one batch drains in multiple batches, oldest first', async () => {
  const outbox = new FakeOutbox();
  for (let i = 0; i < 5; i++) outbox.insert(`id-${i}`, { action: 'x' }, 1_700_000_000_000 + i);
  const fetch = fakeFetch([{ status: 200 }]);
  const client = new AuditClient({ target: { url: 'http://a.test', apiKey: 'k'.repeat(32) }, logger: nullLogger(), fetch, sleep: async () => {}, outbox, batchSize: 2 });

  await client.flush();

  assert.equal(fetch.calls.length, 3, '5 rows at batchSize 2 -> 3 batches (2, 2, 1)');
  assert.equal(outbox.rows.every((r) => r.sentAt !== null), true);
  const firstBatchIds = JSON.parse(/** @type {any} */ (fetch.calls[0].opts).body).events.map((/** @type {any} */ e) => e.id);
  assert.deepEqual(firstBatchIds, ['id-0', 'id-1'], 'oldest rows first');
});

test('AuditClient: 401, 403, 404, a redirect and a 400 from something else keep every event, in both modes, and show as a refusal', async () => {
  for (const answer of [{ status: 401 }, { status: 403 }, { status: 404 }, { status: 301 }, { status: 308 }, { status: 400, text: '<html>The plain HTTP request was sent to HTTPS port</html>' }]) {
    const f = fakeFetch([answer]);
    /** @type {any[]} */ const errors = [];
    const c = new AuditClient({ target: { url: 'http://a.test', apiKey: 'k'.repeat(32) }, logger: { warn() {}, error: (o, m) => errors.push([o, m]) }, fetch: f, sleep: async () => {} });
    c.record({ action: 'x.a' });
    c.record({ action: 'x.b' });
    await c.flush();
    assert.deepEqual([c.buffer.length, c.stats.dropped, c.stats.failed, f.calls.length, c.refusal?.status], [2, 0, 1, 1, answer.status], `${answer.status}: kept, not retried in this flush`);
    assert.match(errors[0][1], /refuses this service.*keeping events/);
    assert.equal(/** @type {any} */ (f.calls[0].opts).redirect, 'manual', 'a followed redirect would turn the POST into a GET');
    assert.ok(AuditMetrics.lines(c).includes(`audit_forward_refused_status ${answer.status}`));

    const outbox = new FakeOutbox();
    outbox.insert('id-1', { action: 'x.a' });
    const d = new AuditClient({ target: { url: 'http://a.test', apiKey: 'k'.repeat(32) }, logger: nullLogger(), fetch: fakeFetch([answer]), sleep: async () => {}, outbox });
    await d.flush();
    assert.equal(outbox.rows[0].sentAt, null, 'an outbox row is never marked sent by a refusal');
    assert.deepEqual(await d.drain({ timeoutMs: 60_000 }), { pending: 1, timedOut: false }, 'a drain does not wait for a refusing target');

    // The key is fixed: everything is delivered and the refusal clears.
    c.fetch = fakeFetch([{ status: 200 }]);
    await c.flush();
    assert.deepEqual([c.buffer.length, c.stats.sent, c.refusal], [0, 2, null]);
    assert.ok(AuditMetrics.lines(c).includes('audit_forward_refused_status 0'));
  }
});

test('AuditClient: after a refusal the timer backs off, doubling up to the cap', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_700_000_000_000 });
  const f = fakeFetch([{ status: 401 }]);
  const c = new AuditClient({ target: { url: 'http://a.test', apiKey: 'k'.repeat(32) }, flushMs: 1_000, logger: nullLogger(), fetch: f, sleep: async () => {} });
  c.record({ action: 'x.a' });
  c.start();
  const run = async (/** @type {number} */ seconds) => { for (let i = 0; i < seconds; i++) { t.mock.timers.tick(1_000); await new Promise((r) => { setImmediate(r); }); } };
  await run(5);
  assert.equal(f.calls.length, 1);
  await run(2);
  assert.equal(f.calls.length, 2, 'second try after 5 s');
  await run(8);
  assert.equal(f.calls.length, 2, 'the pause doubled');
  await run(3_600);
  assert.ok(f.calls.length >= 12 && f.calls.length <= 20, `at most one try per 5 min once capped, got ${f.calls.length}`);
  assert.equal(c.buffer.length, 1);
  await c.close();
});

/** A stand-in for atc-audit's batch endpoint: all or nothing, first bad event answered. @param {(e: any) => { status: number, code: string }|null} check */
function auditService(check) {
  /** @type {any[]} */ const stored = [];
  /** @type {number[]} */ const sizes = [];
  const fetch = /** @type {any} */ (async (/** @type {string} */ _u, /** @type {any} */ init) => {
    const { events } = JSON.parse(init.body);
    sizes.push(events.length);
    for (const e of events) {
      const bad = check(e);
      if (bad) return new Response(JSON.stringify({ error: { code: bad.code, message: 'no' } }), { status: bad.status });
    }
    stored.push(...events);
    return new Response('{}', { status: 201 });
  });
  return { fetch, stored, sizes };
}

test('AuditClient: a 400 or 413 costs only the bad event, in both modes', async () => {
  for (const [status, code] of /** @type {const} */ ([[400, 'VALIDATION_FAILED'], [413, 'META_TOO_LARGE']])) {
    const s = auditService((e) => (e.action === 'x.bad' ? { status, code } : null));
    /** @type {any[]} */ const errors = [];
    const c = new AuditClient({ target: { url: 'http://a.test', apiKey: 'k'.repeat(32) }, logger: { warn() {}, error: (o) => errors.push(o) }, fetch: s.fetch, sleep: async () => {} });
    for (let i = 0; i < 50; i++) c.record({ action: i === 17 ? 'x.bad' : `x.e${i}` });
    await c.flush();
    assert.deepEqual([s.stored.length, c.stats.sent, c.stats.dropped, c.buffer.length], [49, 49, 1, 0]);
    assert.equal(new Set(s.stored.map((e) => e.id)).size, 49, 'no part was sent twice');
    assert.deepEqual([errors.length, errors[0].action, errors[0].status], [1, 'x.bad', status]);
    assert.ok(s.sizes.length < 20, `halving, not one by one: ${s.sizes.length} requests`);

    const outbox = new FakeOutbox();
    for (let i = 0; i < 20; i++) outbox.insert(`row-${String(i).padStart(4, '0')}`, { action: i === 3 ? 'x.bad' : 'x.ok' });
    const d = new AuditClient({ target: { url: 'http://a.test', apiKey: 'k'.repeat(32) }, logger: nullLogger(), fetch: s.fetch, sleep: async () => {}, outbox });
    await d.flush();
    assert.deepEqual([d.stats.sent, d.stats.dropped, outbox.pending(100).length], [19, 1, 0]);
  }
});

test('AuditClient: a refused meta is given up before the event is', async () => {
  const s = auditService((e) => (e.meta?.big ? { status: 413, code: 'META_TOO_LARGE' } : null));
  const c = new AuditClient({ target: { url: 'http://a.test', apiKey: 'k'.repeat(32) }, logger: nullLogger(), fetch: s.fetch, sleep: async () => {} });
  c.record({ action: 'x.a', actor: { type: 'apikey', id: 'shop' }, meta: { big: 'x'.repeat(100) } });
  c.record({ action: 'x.b', meta: { n: 1 } });
  await c.flush();
  assert.deepEqual(s.stored.map((e) => [e.action, e.meta]).sort(), [['x.a', { metaRefused: 'META_TOO_LARGE' }], ['x.b', { n: 1 }]]);
  assert.deepEqual([c.stats.sent, c.stats.dropped], [2, 0]);
});

test('AuditClient: events older than the audit service accepts are delivered with their time in meta, cheaply, and hold up nothing', async () => {
  const day = 86_400_000;
  const s = auditService((e) => (e.at && Date.now() - Date.parse(e.at) > 7 * day ? { status: 400, code: 'TIMESTAMP_INVALID' } : null));
  const outbox = new FakeOutbox();
  const start = Date.now();
  for (let i = 0; i < 400; i++) outbox.insert(`row-${String(i).padStart(4, '0')}`, { action: 'x.e', meta: { i } }, start - 10 * day + i * 36 * 60_000);
  const c = new AuditClient({ target: { url: 'http://a.test', apiKey: 'k'.repeat(32) }, logger: nullLogger(), fetch: s.fetch, sleep: async () => {}, outbox });
  await c.flush();
  assert.deepEqual([s.stored.length, c.stats.dropped, outbox.pending(1000).length], [400, 0, 0]);
  for (const e of s.stored) {
    const at = start - 10 * day + e.meta.i * 36 * 60_000;
    assert.equal(e.at ?? e.meta.occurredAt, new Date(at).toISOString());
    if (at > start - 7 * day + 60_000) assert.ok(e.at, 'an acceptable time stays where it belongs');
  }
  assert.ok(s.sizes.length < 40, `finds the accepted age by halving: ${s.sizes.length} requests`);
});

test('AuditClient: a corrupt outbox row is dropped alone', async () => {
  const outbox = new FakeOutbox();
  outbox.insert('row-0001', { action: 'x.a' });
  outbox.rows[0].payload = '{not json';
  outbox.insert('row-0002', { action: 'x.b' });
  const s = auditService(() => null);
  const c = new AuditClient({ target: { url: 'http://a.test', apiKey: 'k'.repeat(32) }, logger: nullLogger(), fetch: s.fetch, sleep: async () => {}, outbox });
  await c.flush();
  assert.deepEqual([s.stored.map((e) => e.id), c.stats.dropped, outbox.pending(10).length], [['row-0002'], 1, 0]);
});

test('AuditClient: a buffer that overflows while a batch is on the wire loses no unsent event', async () => {
  AuditClient.MAX_BUFFER = 4;
  try {
    /** @type {any[]} */ const stored = [];
    /** @type {AuditClient} */ let c;
    let first = true;
    const fetch = /** @type {any} */ (async (/** @type {string} */ _u, /** @type {any} */ init) => {
      stored.push(...JSON.parse(init.body).events);
      if (first) { first = false; c.record({ action: 'x.e4' }); c.record({ action: 'x.e5' }); } // pushes e0 and e1, already in flight, out of the full buffer
      return new Response('{}', { status: 201 });
    });
    c = new AuditClient({ target: { url: 'http://a.test', apiKey: 'k'.repeat(32) }, batchSize: 2, logger: nullLogger(), fetch, sleep: async () => {} });
    for (let i = 0; i < 4; i++) c.record({ action: `x.e${i}` });
    await c.flush();
    assert.deepEqual(stored.map((e) => e.action), ['x.e0', 'x.e1', 'x.e2', 'x.e3', 'x.e4', 'x.e5']);
  } finally {
    AuditClient.MAX_BUFFER = 5_000;
  }
});

test('AuditClient.clamp: over-long and invalid fields are cut to what atc-audit accepts; distinct long ids stay distinct', () => {
  const long = 'a'.repeat(200);
  const e = AuditClient.clamp(/** @type {any} */ ({
    id: 'aud_12345678', at: '2026-01-01T00:00:00.000Z', action: 'x.y', outcome: 'denied', extra: 'gone',
    actor: { type: 'apikey', id: `${long}1`, name: 'n'.repeat(300), extra: 1 }, target: { type: 'subject', id: `${long}2` },
    ip: 'unknown', userAgent: 'u'.repeat(600), requestId: 'r'.repeat(300), meta: { a: 1 },
  }));
  assert.deepEqual([e.actor?.id.length, e.actor?.name?.length, e.target?.id.length, e.userAgent?.length, e.requestId?.length, e.ip], [128, 200, 128, 512, 128, undefined]);
  assert.notEqual(e.actor?.id, e.target?.id);
  assert.deepEqual([Object.keys(e).includes('extra'), Object.keys(e.actor ?? {}).includes('extra'), e.meta], [false, false, { a: 1 }]);
  const empty = AuditClient.clamp(/** @type {any} */ ({ action: 'x.y', actor: { type: 'user', id: '' }, target: null, ip: null, requestId: '', userAgent: null }));
  assert.deepEqual(JSON.parse(JSON.stringify(empty)), { action: 'x.y' });
  assert.equal(AuditClient.clamp({ action: 'x.y', ip: '2001:db8::1' }).ip, '2001:db8::1');
});

test('AuditClient.close: exactly one request per pending batch, no backoff, what fails stays behind', async () => {
  /** @type {number[]} */ const slept = [];
  const f = fakeFetch([{ throws: true }]);
  const c = new AuditClient({ target: { url: 'http://a.test', apiKey: 'k'.repeat(32) }, batchSize: 2, logger: nullLogger(), fetch: f, sleep: async (ms) => { slept.push(ms); } });
  c.start();
  for (let i = 0; i < 5; i++) c.record({ action: `e${i}` });
  await c.close();
  assert.deepEqual([f.calls.length, slept.length, c.pendingCount(), c.timer], [1, 0, 5, null], 'one attempt for the first batch, no sleep, then it stops');
  const ok = fakeFetch([{ status: 200 }]);
  const d = new AuditClient({ target: { url: 'http://a.test', apiKey: 'k'.repeat(32) }, batchSize: 2, logger: nullLogger(), fetch: ok, sleep: async () => {} });
  for (let i = 0; i < 5; i++) d.record({ action: `e${i}` });
  await d.close();
  assert.deepEqual([ok.calls.length, d.pendingCount(), d.stats.sent], [3, 0, 5], 'a reachable target gets every batch, one request each');
});

test('AuditClient.drain: retries with backoff until empty or the budget is spent; pendingCount reports what is left', async () => {
  let clock = 0;
  const sleep = async (/** @type {number} */ ms) => { clock += ms; };
  const f = fakeFetch([{ throws: true }, { throws: true }, { status: 200 }]);
  const c = new AuditClient({ target: { url: 'http://a.test', apiKey: 'k'.repeat(32) }, logger: nullLogger(), fetch: f, sleep });
  c.start();
  c.record({ action: 'x' });
  assert.equal(c.pendingCount(), 1);
  assert.deepEqual(await c.drain({ timeoutMs: 60_000 }), { pending: 0, timedOut: false });
  assert.deepEqual([f.calls.length, c.timer, c.stats.sent], [3, null, 1]);

  const down = fakeFetch([{ throws: true }]);
  const realStart = Date.now();
  const d = new AuditClient({ target: { url: 'http://a.test', apiKey: 'k'.repeat(32) }, logger: nullLogger(), fetch: down, sleep: async (ms) => { await new Promise((r) => setTimeout(r, Math.min(ms, 5))); } });
  d.record({ action: 'x' });
  const out = await d.drain({ timeoutMs: 100 });
  assert.deepEqual([out.pending, out.timedOut], [1, true]);
  assert.ok(Date.now() - realStart < 2_000, 'a drain never outlives its budget by the backoff schedule');
  assert.equal(d.pendingCount(), 1);
  assert.equal(new AuditClient({ target: null }).pendingCount(), 0);
});

test('AuditClient outbox mode: pendingCount uses count() when the outbox offers it; drain and close work on the outbox', async () => {
  const outbox = new FakeOutbox();
  for (let i = 0; i < 3; i++) outbox.insert(`aud_${i}`, { action: 'x' });
  const f = fakeFetch([{ status: 200 }]);
  const c = new AuditClient({ target: { url: 'http://a.test', apiKey: 'k'.repeat(32) }, batchSize: 1, logger: nullLogger(), fetch: f, sleep: async () => {}, outbox });
  assert.equal(c.pendingCount(), 1, 'without count(): one batch at most');
  /** @type {any} */ (outbox).count = () => outbox.rows.filter((r) => r.sentAt === null).length;
  assert.equal(c.pendingCount(), 3);
  assert.deepEqual(await c.drain({ timeoutMs: 1_000 }), { pending: 0, timedOut: false });
  assert.equal(f.calls.length, 3);
});

test('AuditMetrics: enabled flag, outcome counters, the pending gauge and the refusal status', () => {
  const on = AuditMetrics.lines({ enabled: true, stats: { recorded: 5, sent: 3, dropped: 1, failed: 2 }, buffer: [1, 2], refusal: { status: 401 } });
  for (const line of ['audit_forward_enabled 1', 'audit_forward_events_total{result="dropped"} 1', 'audit_forward_events_total{result="failed"} 2', 'audit_forward_pending 2', 'audit_forward_refused_status 401']) assert.ok(on.includes(line), line);
  assert.ok(AuditMetrics.lines({ enabled: true, buffer: [1], pendingCount: () => 7 }).includes('audit_forward_pending 7'), 'an outbox backlog wins over the buffer');
  const off = AuditMetrics.lines(undefined);
  assert.ok(off.includes('audit_forward_enabled 0') && off.includes('audit_forward_events_total{result="recorded"} 0') && off.includes('audit_forward_refused_status 0'));
});

/** Values an event may carry by mistake: no string form, or no JSON form. */
const HOSTILE = () => {
  const cyclic = /** @type {any} */ ({ a: 1 });
  cyclic.self = cyclic;
  return {
    'an object with a broken toString': JSON.parse('{"toString":1,"valueOf":1}'), 'an object without a prototype': Object.create(null), 'a symbol': Symbol('x'), 'a function': () => {},
    'a cyclic object': cyclic, 'a bigint': 12n, 'an object whose toJSON throws': { toJSON() { throw new Error('no'); } }, 'NaN': NaN,
  };
};

test('AuditClient.clamp: total over any field value; the result always has a JSON form', () => {
  for (const [name, v] of Object.entries(HOSTILE())) {
    for (const field of ['id', 'at', 'action', 'outcome', 'actor', 'target', 'ip', 'userAgent', 'requestId', 'meta']) {
      assert.doesNotThrow(() => JSON.stringify(AuditClient.clamp(/** @type {any} */ ({ id: 'aud_12345678', action: 'x.y', [field]: v }))), `${field}: ${name}`);
    }
    for (const field of ['type', 'id', 'name']) {
      assert.doesNotThrow(() => JSON.stringify(AuditClient.clamp(/** @type {any} */ ({ action: 'x.y', target: { type: 't', id: '1', [field]: v } }))), `target.${field}: ${name}`);
    }
    assert.doesNotThrow(() => JSON.stringify(AuditClient.clamp({ action: 'x.y', meta: { deep: [v] } })), `inside meta: ${name}`);
  }
  assert.deepEqual(AuditClient.clamp(/** @type {any} */ ({ action: 'x.y', actor: { type: 'user', id: 42 }, target: { type: 'row', id: 12n }, meta: { n: 12n } })), { action: 'x.y', actor: { type: 'user', id: '42' }, target: { type: 'row', id: '12' }, meta: { n: '12' } }, 'numbers and bigints have a string form');
  const cyclic = HOSTILE()['a cyclic object'];
  assert.deepEqual(AuditClient.clamp({ action: 'x.y', meta: cyclic }), { action: 'x.y', meta: { metaRefused: 'NOT_SERIALIZABLE' } });
});

test('AuditClient: a malformed event never holds up the ones behind it, in both modes', async () => {
  for (const [name, v] of Object.entries(HOSTILE())) {
    for (const bad of [{ action: 'x.bad', target: { type: 't', id: v } }, { action: 'x.bad', meta: { v } }, { action: 'x.bad', meta: v }]) {
      const s = auditService(() => null);
      const c = new AuditClient({ target: { url: 'http://a.test', apiKey: 'k'.repeat(32) }, logger: nullLogger(), fetch: s.fetch, sleep: async () => {} });
      assert.doesNotThrow(() => c.record(/** @type {any} */ (bad)), name);
      c.record({ action: 'x.good' });
      await c.flush();
      assert.ok(s.stored.some((e) => e.action === 'x.good'), `delivered behind ${name}`);
      assert.equal(c.buffer.length, 0);
    }
  }
  const outbox = new FakeOutbox();
  outbox.insert('row-0001', { action: 'x.bad', target: { type: 't', id: { toString: 1, valueOf: 1 } } });
  outbox.insert('row-0002', { action: 'x.bad', actor: null, target: { type: { toString: 1, valueOf: 1 }, id: 'a' } });
  outbox.rows.push({ id: 'row-0003', at: NaN, payload: '{"action":"x.bad"}', sentAt: null }); // no such time: toISOString throws
  outbox.insert('row-0004', { action: 'x.good' });
  const s = auditService(() => null);
  const d = new AuditClient({ target: { url: 'http://a.test', apiKey: 'k'.repeat(32) }, logger: nullLogger(), fetch: s.fetch, sleep: async () => {}, outbox });
  await d.flush();
  assert.ok(s.stored.some((e) => e.id === 'row-0004'));
  assert.equal(outbox.pending(10).length, 0);
});

test('AuditClient: an event that cannot be read is dropped alone, counted and logged, at record() and in the buffer', async () => {
  const unreadable = () => /** @type {any} */ ({ action: 'x.bad', get target() { throw new Error('unreadable'); } });
  const s = auditService(() => null);
  /** @type {any[]} */ const errors = [];
  const c = new AuditClient({ target: { url: 'http://a.test', apiKey: 'k'.repeat(32) }, logger: { warn() {}, error: (o) => errors.push(o) }, fetch: s.fetch, sleep: async () => {} });
  assert.equal(c.record(unreadable()), false);
  assert.deepEqual([c.buffer.length, c.stats.dropped, errors.length], [0, 1, 1], 'never enters the buffer');
  c.buffer.push(unreadable()); // as if it had got in
  c.record({ action: 'x.good' });
  await c.flush();
  assert.deepEqual([s.stored.map((e) => e.action), c.buffer.length, c.stats.dropped, c.stats.sent, errors.length], [['x.good'], 0, 2, 1, 2]);
});

test('AuditClient.clamp: a NUL and half a surrogate pair never reach the audit service, wherever they are', () => {
  const bad = 'a\0b\ud800c';
  const e = AuditClient.clamp({ action: 'x.y', actor: { type: 'user', id: bad, name: bad }, target: { type: 'flag', id: `${bad}${'x'.repeat(200)}`, name: bad }, userAgent: bad, requestId: bad });
  assert.deepEqual([e.actor?.id, e.actor?.name, e.target?.name, e.userAgent, e.requestId], Array(5).fill('a\uFFFDb\uFFFDc'));
  assert.match(String(e.target?.id), /^a\uFFFDb\uFFFDcx+~[0-9a-f]{16}$/);
});

test('AuditClient.drain: a failing audit service is asked a few times in the last second, not in a loop', async () => {
  let requests = 0;
  const fetch = /** @type {any} */ (async () => { requests += 1; return new Response('', { status: 503 }); });
  const client = new AuditClient({ target: { url: 'http://a.test', apiKey: 'k'.repeat(32) }, logger: nullLogger(), fetch });
  client.record({ action: 'x.y' });
  assert.deepEqual(await client.drain({ timeoutMs: 700 }), { pending: 1, timedOut: true });
  assert.ok(requests <= 4, `${requests} requests`);
});
