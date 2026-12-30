import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { CallError, HttpCaller } from '../src/http.js';

/** @param {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void} handler */
async function withServer(handler) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
  return { port, close: () => new Promise((r) => server.close(() => r(undefined))) };
}

/** @param {number} port */
function target(port) {
  return { url: new URL(`http://127.0.0.1:${port}/`), address: '127.0.0.1', family: /** @type {4} */ (4) };
}

test('send: a 2xx response resolves with status and body snippet', async (t) => {
  const { port, close } = await withServer((req, res) => { res.writeHead(201, { 'content-type': 'text/plain' }); res.end('created'); });
  t.after(close);
  const out = await HttpCaller.send(target(port), 'POST', {}, 'hello', 2_000);
  assert.deepEqual(out, { httpStatus: 201, response: 'created' });
});

test('send: a non-2xx response rejects with CallError, retryable per isRetryableStatus', async (t) => {
  const { port, close } = await withServer((req, res) => { res.writeHead(500); res.end('boom'); });
  t.after(close);
  await assert.rejects(HttpCaller.send(target(port), 'GET', {}, '', 2_000), (/** @type {CallError} */ err) => {
    assert.equal(err.httpStatus, 500);
    assert.equal(err.retryable, true);
    assert.match(err.message, /^target responded 500/);
    return true;
  });
});

test('send: label parameter changes the error message noun (webhook-out\'s "receiver")', async (t) => {
  const { port, close } = await withServer((req, res) => { res.writeHead(503); res.end(); });
  t.after(close);
  await assert.rejects(HttpCaller.send(target(port), 'GET', {}, '', 2_000, 'receiver'), (/** @type {CallError} */ err) => {
    assert.match(err.message, /^receiver responded 503/);
    return true;
  });
});

test('send: a non-retryable 4xx is marked retryable: false', async (t) => {
  const { port, close } = await withServer((req, res) => { res.writeHead(400); res.end(); });
  t.after(close);
  await assert.rejects(HttpCaller.send(target(port), 'GET', {}, '', 2_000), (/** @type {CallError} */ err) => {
    assert.equal(err.retryable, false);
    return true;
  });
});

test('send: response body over MAX_RESPONSE is truncated, not buffered unbounded', async (t) => {
  const { port, close } = await withServer((req, res) => { res.writeHead(500); res.end('x'.repeat(5_000)); });
  t.after(close);
  await assert.rejects(HttpCaller.send(target(port), 'GET', {}, '', 2_000), (/** @type {CallError} */ err) => {
    assert.ok(err.response.length <= HttpCaller.MAX_RESPONSE);
    return true;
  });
});

test('send: connection refused rejects with a retryable CallError', async () => {
  await assert.rejects(HttpCaller.send(target(1), 'GET', {}, '', 1_000), CallError);
});

test('isRetryableStatus: 408/425/429/5xx retryable, other 4xx not', () => {
  assert.equal(HttpCaller.isRetryableStatus(408), true);
  assert.equal(HttpCaller.isRetryableStatus(429), true);
  assert.equal(HttpCaller.isRetryableStatus(500), true);
  assert.equal(HttpCaller.isRetryableStatus(404), false);
  assert.equal(HttpCaller.isRetryableStatus(401), false);
});

test('send: a slow-drip body that never idles still trips the total deadline', async (t) => {
  const { port, close } = await withServer((req, res) => {
    res.writeHead(200);
    const timer = setInterval(() => res.write('.'), 50);
    req.on('close', () => clearInterval(timer));
  });
  t.after(close);
  const started = Date.now();
  await assert.rejects(HttpCaller.send(target(port), 'GET', {}, '', 400), (/** @type {CallError} */ err) => {
    assert.equal(err.code, 'TIMEOUT');
    assert.equal(err.retryable, true);
    return true;
  });
  assert.ok(Date.now() - started < 2_000, 'deadline fired, not the per-chunk idle timer');
});

test('send: once the snippet cap is reached the response is destroyed, not drained to the end', async (t) => {
  let ended = false;
  const { port, close } = await withServer((req, res) => {
    res.writeHead(200);
    res.write('x'.repeat(HttpCaller.MAX_RESPONSE + 10));
    setTimeout(() => { ended = true; res.end(); }, 1_500).unref();
  });
  t.after(close);
  const out = await HttpCaller.send(target(port), 'GET', {}, '', 5_000);
  assert.equal(out.httpStatus, 200);
  assert.equal(out.response.length, HttpCaller.MAX_RESPONSE);
  assert.equal(ended, false, 'resolved before the server finished the body');
});

test('send: an aborted signal destroys the request at once and rejects with a non-retryable CANCELLED error', async (t) => {
  let seen = false;
  const { port, close } = await withServer((req) => { seen = true; req.on('close', () => {}); /* never answers */ });
  t.after(close);
  const ac = new AbortController();
  const pending = HttpCaller.send(target(port), 'POST', {}, 'x', 10_000, 'target', { signal: ac.signal });
  await new Promise((r) => setTimeout(r, 50));
  const started = Date.now();
  ac.abort();
  await assert.rejects(pending, (/** @type {CallError} */ err) => {
    assert.equal(err.code, 'CANCELLED');
    assert.equal(err.retryable, false);
    assert.match(err.message, /target call cancelled/);
    return true;
  });
  assert.ok(Date.now() - started < 1_000, 'did not wait for the timeout');
  assert.equal(seen, true);
  // already aborted: rejected before any socket is opened
  const done = new AbortController();
  done.abort();
  await assert.rejects(HttpCaller.send(target(port), 'GET', {}, '', 1_000, 'receiver', { signal: done.signal }), (/** @type {CallError} */ err) => err.code === 'CANCELLED' && /receiver call cancelled/.test(err.message));
});

test('send: maxResponse raises the kept body size for callers that parse the answer', async (t) => {
  const big = 'x'.repeat(3_000);
  const { port, close } = await withServer((req, res) => { res.writeHead(200); res.end(big); });
  t.after(close);
  const short = await HttpCaller.send(target(port), 'GET', {}, '', 2_000);
  assert.equal(short.response.length, HttpCaller.MAX_RESPONSE);
  const long = await HttpCaller.send(target(port), 'GET', {}, '', 2_000, 'target', { maxResponse: 8_192 });
  assert.equal(long.response, big);
});

test('send: never connects to a link-local or metadata address, whoever vetted the target', async () => {
  const refused = (/** @type {CallError} */ err) => err instanceof CallError && err.code === 'PRIVATE_ADDRESS' && err.retryable === false;
  const url = new URL('http://workers.internal/');
  await assert.rejects(HttpCaller.send({ url, address: '169.254.169.254', family: 4 }, 'GET', {}, '', 300), refused);
  await assert.rejects(HttpCaller.send({ url, address: '::ffff:169.254.169.254', family: 6 }, 'GET', {}, '', 300), refused);
  await assert.rejects(HttpCaller.send({ url: new URL('http://[fd00:ec2::254]/'), address: '127.0.0.1', family: 4 }, 'GET', {}, '', 300), refused, 'a literal host is dialled without the pinned lookup');
});

test('send: Retry-After reaches the caller as milliseconds, from seconds or a date; an unreadable one is absent', async (t) => {
  /** @type {string|undefined} */ let header;
  const { port, close } = await withServer((req, res) => { res.writeHead(429, header === undefined ? {} : { 'retry-after': header }); res.end(); });
  t.after(close);
  const refused = async (/** @type {string|undefined} */ value) => {
    header = value;
    return HttpCaller.send(target(port), 'GET', {}, '', 2_000).then(() => assert.fail('resolved'), (/** @type {CallError} */ err) => err.retryAfterMs);
  };
  assert.equal(await refused('120'), 120_000);
  assert.equal(await refused('soon'), undefined);
  assert.equal(await refused(undefined), undefined);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2030-01-01T00:00:00Z') });
  assert.equal(await refused('Tue, 01 Jan 2030 00:05:00 GMT'), 300_000);
  assert.equal(await refused('Mon, 31 Dec 2029 00:00:00 GMT'), 0, 'a date that has passed asks for no delay');
});
