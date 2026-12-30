import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { CallError, NetGuard, NetGuardError, OutboundCall } from '../src/http.js';

/**
 * A receiver behind a name whose lookup takes `dnsMs` and whose answer takes `answerMs`.
 * @param {import('node:test').TestContext} t @param {{ dnsMs?: number, answerMs?: number }} [o]
 */
async function receiver(t, { dnsMs = 0, answerMs = 0 } = {}) {
  /** @type {import('node:http').IncomingMessage[]} */ const hits = [];
  const server = createServer((req, res) => { hits.push(req); setTimeout(() => res.writeHead(200).end('ok'), answerMs); });
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  const lookup = /** @type {any} */ (() => new Promise((r) => setTimeout(() => r([{ address: '127.0.0.1', family: 4 }]), dnsMs)));
  return { hits, url: `http://hooks.example:${port}/hook?a=1`, guard: new NetGuard({ allowHttp: true, allowPrivate: true, allowedHosts: ['hooks.example'], lookup }) };
}
const timed = async (/** @type {() => Promise<unknown>} */ fn) => { const at = performance.now(); await fn(); return performance.now() - at; };

test('OutboundCall: a lookup that outlives the budget ends the call at the budget and sends nothing', async (t) => {
  const rx = await receiver(t, { dnsMs: 500 });
  const took = await timed(() => assert.rejects(new OutboundCall({ timeoutMs: 150, label: 'receiver' }).send(rx.guard, rx.url, { headers: {} }), (/** @type {any} */ e) => e instanceof CallError
    && e.message === 'receiver timed out after 150ms resolving the address' && e.code === 'TIMEOUT' && e.retryable === true && e.statusCode === 504));
  assert.ok(took >= 140 && took < 450, `took ${Math.round(took)} ms`);
  await new Promise((r) => setTimeout(r, 450)); // the lookup answers now; nothing may follow it
  assert.equal(rx.hits.length, 0);
});

test('OutboundCall: the request runs on what the lookup left, and its timeout names the whole budget', async (t) => {
  const rx = await receiver(t, { dnsMs: 250, answerMs: 300 });
  const took = await timed(() => assert.rejects(new OutboundCall({ timeoutMs: 400 }).send(rx.guard, rx.url, { headers: {} }), { message: 'target timed out after 400ms', code: 'TIMEOUT' }));
  assert.ok(took < 520, `250 ms of lookup plus 400 ms would be too long: ${Math.round(took)} ms`);
  assert.equal(rx.hits.length, 1);
});

test('OutboundCall: headers may be made for the vetted target, after the lookup', async (t) => {
  const rx = await receiver(t, { dnsMs: 30 });
  const at = performance.now();
  let made = 0;
  const out = await new OutboundCall({ timeoutMs: 2_000 }).send(rx.guard, rx.url, { method: 'PUT', body: 'x', headers: (target) => { made = performance.now() - at; return { 'content-length': '1', 'x-path': `${target.url.pathname}${target.url.search}` }; } });
  assert.deepEqual([out.httpStatus, out.response, rx.hits[0].method, rx.hits[0].headers['x-path']], [200, 'ok', 'PUT', '/hook?a=1']);
  assert.ok(made >= 25, 'a signature carries the time of sending');
});

test('OutboundCall: a refused address keeps the code and status of the guard, a caller giving up is CANCELLED', async (t) => {
  const rx = await receiver(t, { dnsMs: 100, answerMs: 1_000 });
  const send = (/** @type {string} */ url, /** @type {AbortSignal} */ signal = new AbortController().signal) => new OutboundCall({ timeoutMs: 2_000, signal }).send(rx.guard, url, { headers: {} });
  await assert.rejects(send('http://elsewhere.example/'), (/** @type {any} */ e) => e instanceof CallError && e.code === 'HOST_NOT_ALLOWED' && e.retryable === false && e.statusCode === 422 && e.cause instanceof NetGuardError);
  const cancelled = { name: 'CallError', message: 'target call cancelled', code: 'CANCELLED', retryable: false };
  for (const ms of [20, 200]) { // during the lookup, during the request
    const gone = new AbortController();
    setTimeout(() => gone.abort(), ms);
    await assert.rejects(send(rx.url, gone.signal), cancelled);
  }
});

test('OutboundCall: several attempts share one budget; without a label the messages have none', async (t) => {
  const rx = await receiver(t, { answerMs: 90 });
  const call = new OutboundCall({ timeoutMs: 250, label: '' });
  let sent = 0;
  await assert.rejects(async () => { for (;;) { await call.send(rx.guard, rx.url, { headers: {} }); sent += 1; } }, (/** @type {any} */ e) => /^timed out after 250ms/.test(e.message));
  assert.ok(sent >= 1 && sent <= 2, `${sent} attempts`);
  assert.ok(call.left <= 5, `${call.left} ms left`);
});
