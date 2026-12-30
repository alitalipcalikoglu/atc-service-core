import assert from 'node:assert/strict';
import { connect } from 'node:net';
import Fastify from 'fastify';
import { test } from 'node:test';
import { ConfigError, EnvReader, parseTrustProxyHops } from '../src/config.js';
import { registerRequestContext, requestOptions } from '../src/fastify-helpers.js';
import { ProxyChain } from '../src/proxy-chain.js';

/** @param {number} hops */
function echoApp(hops) {
  const app = Fastify({ ...requestOptions({ trustProxyHops: hops, logLevel: 'silent' }) });
  registerRequestContext(app, { trustProxyHops: hops });
  app.get('/', async (request) => ({ ip: request.ip, ips: request.ips ?? null, host: request.host, protocol: request.protocol }));
  return app;
}

/** @param {number} hops @param {Record<string, string>} headers */
async function seen(hops, headers) {
  return (await echoApp(hops).inject({ url: '/', headers: { host: 'real.test', ...headers }, remoteAddress: '192.0.2.1' })).json();
}

test('requestOptions: the client is the entry the outermost trusted proxy appended, never the leftmost one', async () => {
  assert.equal((await seen(0, { 'x-forwarded-for': '6.6.6.6' })).ip, '192.0.2.1', 'no proxy: the header is ignored');
  assert.equal((await seen(1, { 'x-forwarded-for': '6.6.6.6, 203.0.113.9' })).ip, '203.0.113.9', 'the forged entry is left of the proxy\'s');
  const two = await seen(2, { 'x-forwarded-for': '6.6.6.6, 203.0.113.9, 198.51.100.2' });
  assert.equal(two.ip, '203.0.113.9');
  assert.deepEqual(two.ips, ['192.0.2.1', '198.51.100.2', '203.0.113.9'], 'nothing the client wrote survives in ips');
  assert.equal((await seen(1, { 'x-forwarded-for': '6.6.6.6,, , 203.0.113.9' })).ip, '203.0.113.9', 'empty entries do not shift the count');
});

test('requestOptions: an incomplete chain falls back to the socket address and loses every forwarding header', async () => {
  const short = await seen(2, { 'x-forwarded-for': '6.6.6.6', 'x-forwarded-host': 'evil.test', 'x-forwarded-proto': 'https' });
  assert.deepEqual([short.ip, short.host, short.protocol], ['192.0.2.1', 'real.test', 'http']);
  const none = await seen(1, { 'x-forwarded-host': 'evil.test' });
  assert.deepEqual([none.ip, none.host], ['192.0.2.1', 'real.test']);
  for (const bad of ['', 'unknown', '203.0.113.9, ', '1.2.3.4.5', '999.1.1.1', '203.0.113.9 6.6.6.6']) {
    assert.equal((await seen(1, { 'x-forwarded-for': bad })).ip, '192.0.2.1', JSON.stringify(bad));
  }
  assert.equal((await seen(2, { 'x-forwarded-for': '6.6.6.6, , 198.51.100.2' })).ip, '192.0.2.1', 'a hole inside the trusted part breaks the chain');
  const whole = await seen(1, { 'x-forwarded-for': '203.0.113.9', 'x-forwarded-host': 'shop.test', 'x-forwarded-proto': 'https' });
  assert.deepEqual([whole.ip, whole.host, whole.protocol], ['203.0.113.9', 'shop.test', 'https']);
});

test('requestOptions: repeated X-Forwarded-For lines on a real socket count as one list', async (t) => {
  const app = echoApp(1);
  await app.listen({ port: 0, host: '127.0.0.1' });
  t.after(() => app.close());
  const { port } = /** @type {import('node:net').AddressInfo} */ (app.server.address());
  const text = await new Promise((resolve, reject) => {
    const s = connect(port, '127.0.0.1', () => s.write('GET / HTTP/1.1\r\nHost: x\r\nX-Forwarded-For: 6.6.6.6\r\nX-Forwarded-For: 203.0.113.9\r\nConnection: close\r\n\r\n'));
    let out = '';
    s.on('data', (c) => { out += c; });
    s.on('end', () => resolve(out));
    s.on('error', reject);
  });
  assert.match(text, /"ip":"203\.0\.113\.9"/);
});

test('ProxyChain: ports are cut off, IPv6 is understood, clientAddress serves callers without Fastify', () => {
  assert.equal(ProxyChain.clientAddress('203.0.113.9:4711', 'sock', 1), '203.0.113.9');
  assert.equal(ProxyChain.clientAddress('[2001:db8::7]:4711', 'sock', 1), '2001:db8::7');
  assert.equal(ProxyChain.clientAddress('2001:db8::7', 'sock', 1), '2001:db8::7');
  assert.equal(ProxyChain.clientAddress('[203.0.113.9]', 'sock', 1), 'sock');
  assert.equal(ProxyChain.clientAddress(null, 'sock', 1), 'sock');
  assert.equal(ProxyChain.clientAddress('203.0.113.9', 'sock', 0), 'sock');
});

test('hop counts are checked, so a service that forgets the option does not start', () => {
  for (const bad of [undefined, true, -1, 1.5, 11]) assert.throws(() => requestOptions(/** @type {any} */ ({ trustProxyHops: bad })), TypeError, String(bad));
  assert.throws(() => registerRequestContext(Fastify(), /** @type {any} */ ({ trustProxy: true })), TypeError);
});

test('parseTrustProxyHops: 0 by default, bounded, and a leftover TRUST_PROXY names its replacement', () => {
  const parse = (/** @type {Record<string, string>} */ env) => parseTrustProxyHops(new EnvReader(env));
  assert.equal(parse({}), 0);
  assert.equal(parse({ TRUST_PROXY_HOPS: '2' }), 2);
  for (const bad of ['-1', '11', 'true', '1.5']) assert.throws(() => parse({ TRUST_PROXY_HOPS: bad }), ConfigError);
  for (const old of ['true', 'false', '1']) assert.throws(() => parse({ TRUST_PROXY: old, TRUST_PROXY_HOPS: '1' }), (e) => e instanceof ConfigError && /TRUST_PROXY_HOPS/.test(e.message));
});
