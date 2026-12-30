import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { NetGuard } from '../src/net-guard.js';
import { ServiceClient, ServiceClientError } from '../src/service-client.js';

/**
 * @param {({ status?: number, body?: unknown, headers?: Record<string, string>, throws?: string } )[]} answers
 */
function fakeFetch(answers) {
  /** @type {{ url: string, init: any }[]} */
  const calls = [];
  let i = 0;
  const fn = async (/** @type {string} */ url, /** @type {any} */ init) => {
    calls.push({ url, init });
    const a = answers[Math.min(i++, answers.length - 1)];
    if (a.throws) { const e = new Error(a.throws); e.name = a.throws === 'timeout' ? 'TimeoutError' : 'TypeError'; throw e; }
    const text = a.body === undefined ? '' : typeof a.body === 'string' ? a.body : JSON.stringify(a.body);
    const headers = new Headers({ 'content-type': 'application/json', ...(a.headers ?? {}) });
    return new Response(a.status === 204 ? null : text, { status: a.status ?? 200, headers });
  };
  return { fetch: /** @type {typeof fetch} */ (/** @type {unknown} */ (fn)), calls };
}

/** @type {number[]} */
const slept = [];
const sleep = async (/** @type {number} */ ms) => { slept.push(ms); };
const client = (/** @type {ReturnType<typeof fakeFetch>} */ f, /** @type {Partial<ConstructorParameters<typeof ServiceClient>[0]>} */ o = {}) => new ServiceClient({ baseUrl: 'https://media.test:3003/', apiKey: 'k'.repeat(40), name: 'atc-media', fetch: f.fetch, sleep, ...o });

test('ServiceClient: bearer, JSON body and query, parsed answer; a 204 or empty body is null', async () => {
  const f = fakeFetch([{ status: 201, body: { file: { id: 'f1' } } }, { status: 204 }]);
  const c = client(f);
  assert.deepEqual(await c.post('/v1/files', { body: { name: 'a.txt' }, query: { visibility: 'private', skip: undefined }, idempotencyKey: 'abcdefgh' }), { file: { id: 'f1' } });
  assert.equal(f.calls[0].url, 'https://media.test:3003/v1/files?visibility=private');
  assert.deepEqual([f.calls[0].init.method, f.calls[0].init.headers.authorization, f.calls[0].init.headers['content-type'], f.calls[0].init.headers['idempotency-key'], f.calls[0].init.body, f.calls[0].init.redirect], ['POST', `Bearer ${'k'.repeat(40)}`, 'application/json', 'abcdefgh', '{"name":"a.txt"}', 'error']);
  assert.equal(await c.delete('v1/files/f1'), null);
});

test('ServiceClient: transient answers and network errors retry with backoff; the error carries the target code', async () => {
  slept.length = 0;
  const f = fakeFetch([{ status: 503, body: { error: { code: 'DATABASE_UNAVAILABLE', message: 'down' } } }, { throws: 'timeout' }, { status: 200, body: { ok: true } }]);
  assert.deepEqual(await client(f).get('/v1/info'), { ok: true });
  assert.deepEqual([f.calls.length, slept], [3, [200, 400]]);
  const g = fakeFetch([{ status: 404, body: { error: { code: 'FILE_NOT_FOUND', message: 'no such file' } } }]);
  await assert.rejects(client(g).get('/v1/files/x'), (/** @type {any} */ e) => e instanceof ServiceClientError && e.code === 'FILE_NOT_FOUND' && e.status === 404 && e.retryable === false && /atc-media answered 404 FILE_NOT_FOUND: no such file/.test(e.message));
  assert.equal(g.calls.length, 1, 'a 4xx is not retried');
  const h = fakeFetch([{ status: 500, body: 'oops' }]);
  await assert.rejects(client(h, { retries: 1 }).get('/x'), (/** @type {any} */ e) => e.code === 'HTTP_500' && e.retryable === true && e.body === 'oops');
  assert.equal(h.calls.length, 2);
});

test('ServiceClient: a bare POST is not retried unless it carries an Idempotency-Key or retry: true', async () => {
  const f = fakeFetch([{ status: 503 }, { status: 200, body: {} }]);
  await assert.rejects(client(f).post('/v1/jobs', { body: {} }), /503/);
  assert.equal(f.calls.length, 1);
  const g = fakeFetch([{ status: 503 }, { status: 200, body: { ok: 1 } }]);
  assert.deepEqual(await client(g).post('/v1/jobs', { body: {}, idempotencyKey: 'job-00001' }), { ok: 1 });
  assert.equal(g.calls.length, 2);
});

test('ServiceClient: Retry-After is honoured, and the total deadline bounds retries and backoff', async () => {
  slept.length = 0;
  let clock = 1_000_000;
  const now = () => clock;
  const f = fakeFetch([{ status: 429, headers: { 'retry-after': '2' } }, { status: 200, body: {} }]);
  await client(f, { now }).get('/x');
  assert.deepEqual(slept, [2000], 'the target said two seconds');
  const g = fakeFetch([{ status: 503 }]);
  const c = client(g, { now, deadlineMs: 1_000, retries: 10, backoffMs: 400, sleep: async (ms) => { clock += ms; } });
  await assert.rejects(c.get('/x'), (/** @type {any} */ e) => e.code === 'DEADLINE' && /deadline of 1000 ms spent/.test(e.message) && e.cause instanceof ServiceClientError);
  assert.ok(g.calls.length <= 3, `bounded by the deadline, not by retries: ${g.calls.length} attempts`);
  const h = fakeFetch([{ status: 200, body: {}, headers: { 'content-length': String(9 * 1024 * 1024) } }]);
  await assert.rejects(client(h).get('/big'), (/** @type {any} */ e) => e.code === 'RESPONSE_TOO_LARGE');
});

test('ServiceClient: the NetGuard allowlist is checked before every attempt', async () => {
  const f = fakeFetch([{ status: 200, body: {} }]);
  const guard = new NetGuard({ allowHttp: true, allowPrivate: false, lookup: /** @type {any} */ (async () => [{ address: '10.0.0.5', family: 4 }]) });
  await assert.rejects(client(f, { baseUrl: 'http://internal.test', guard }).get('/x'), (/** @type {any} */ e) => e instanceof ServiceClientError && e.code === 'TARGET_BLOCKED' && e.retryable === false);
  assert.equal(f.calls.length, 0, 'blocked before any request left');
  const open = new NetGuard({ allowHttp: true, allowPrivate: true, lookup: /** @type {any} */ (async () => [{ address: '10.0.0.5', family: 4 }]) });
  assert.deepEqual(await client(f, { baseUrl: 'http://internal.test', guard: open }).get('/x'), {});
});

test('ServiceClient: DNS, connect and response share one attempt budget; a hung resolver ends at the deadline', async () => {
  const at = /** @type {any} */ ([{ address: '93.184.216.34', family: 4 }]);
  // A resolver that never answers; the timer stands in for the pending getaddrinfo call.
  const hung = new NetGuard({ lookup: /** @type {any} */ (() => new Promise(() => { setTimeout(() => {}, 2_000); })) });
  const f = fakeFetch([{ status: 200, body: { ok: true } }]);
  let started = Date.now();
  await assert.rejects(client(f, { guard: hung, timeoutMs: 300, deadlineMs: 300, retries: 0 }).get('/x'), (/** @type {any} */ e) => e instanceof ServiceClientError && e.code === 'TIMEOUT' && e.statusCode === 504 && /** @type {any} */ (e.cause)?.code === 'TIMEOUT');
  let took = Date.now() - started;
  assert.ok(took >= 280 && took < 1_000, `ended at the deadline (${took} ms)`);
  assert.equal(f.calls.length, 0, 'nothing is sent without a resolved address');

  started = Date.now();
  await assert.rejects(client(f, { guard: hung, timeoutMs: 150, deadlineMs: 2_000, retries: 1 }).get('/x'), (/** @type {any} */ e) => e.code === 'TIMEOUT' && e.retryable === true);
  took = Date.now() - started;
  assert.ok(took >= 280 && took < 1_500, `a DNS timeout is retried within the deadline (${took} ms)`);

  // 200 ms of lookup leaves 100 ms of the 300 ms budget: a 150 ms answer is too late, a fast one is in time.
  const slow = new NetGuard({ lookup: /** @type {any} */ (() => new Promise((r) => setTimeout(() => r(at), 200))) });
  const late = /** @type {typeof fetch} */ ((_url, init) => new Promise((resolve, reject) => {
    const answer = setTimeout(() => resolve(new Response('{}', { status: 200 })), 150);
    init?.signal?.addEventListener('abort', () => { clearTimeout(answer); reject(Object.assign(new Error('aborted'), { name: 'TimeoutError' })); });
  }));
  await assert.rejects(new ServiceClient({ baseUrl: 'https://mt.test', guard: slow, fetch: late, timeoutMs: 300, deadlineMs: 300, retries: 0 }).get('/x'), (/** @type {any} */ e) => e.code === 'TIMEOUT');
  assert.deepEqual(await client(fakeFetch([{ status: 200, body: { ok: true } }]), { guard: slow, timeoutMs: 300, deadlineMs: 300, retries: 0 }).get('/x'), { ok: true });

  // The signal handed to fetch is the one the lookup raced: started before the lookup.
  const seen = fakeFetch([{ status: 200, body: {} }]);
  await client(seen, { guard: slow, timeoutMs: 300, retries: 0 }).get('/x');
  assert.ok(seen.calls[0].init.signal instanceof AbortSignal);
});

test('ServiceClient: a body that stops arriving is a TIMEOUT like a missing answer, and an endless one ends at the limit', async () => {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"a":');
    if (req.url !== '/endless') return;
    const chunk = Buffer.alloc(64 * 1024, 0x20);
    const more = () => { while (!res.destroyed && res.write(chunk)); };
    res.on('drain', more).on('error', () => {});
    more();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  const c = new ServiceClient({ baseUrl: `http://127.0.0.1:${port}`, name: 'atc-media', timeoutMs: 200, retries: 0, maxResponseBytes: 1024 * 1024 });
  try {
    await assert.rejects(c.get('/stalled'), (/** @type {any} */ e) => e instanceof ServiceClientError && e.code === 'TIMEOUT' && e.statusCode === 504 && e.message === 'atc-media: no answer within 200 ms');
    c.timeoutMs = 5_000;
    await assert.rejects(c.get('/endless'), (/** @type {any} */ e) => e.code === 'RESPONSE_TOO_LARGE' && e.status === 200 && e.retryable === false);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('ServiceClient.parseRetryAfter: seconds or an HTTP date', () => {
  assert.equal(ServiceClient.parseRetryAfter('3', 0), 3000);
  assert.equal(ServiceClient.parseRetryAfter(new Date(10_000).toUTCString(), 4_000), 6000);
  assert.equal(ServiceClient.parseRetryAfter('soon', 0), null);
});
