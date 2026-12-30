import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { connect } from 'node:net';
import Fastify from 'fastify';
import { test } from 'node:test';
import { ConfigError, EnvReader, parseTrustedProxies } from '../src/config.js';
import { registerRequestContext, requestOptions } from '../src/fastify-helpers.js';
import { ProxyChain, ProxyListError } from '../src/proxy-chain.js';
import { RequestContext } from '../src/request-context.js';

/**
 * The table atc-gateway's own suite runs too (`test/fixtures/proxy-cases.json` there is this file, byte
 * for byte). `forwarded` = the entries that count, client first; `null` = no listed proxy forwarded it.
 * @type {{ lists: { valid: [string[], string[]][], invalid: string[] }, requests: { name: string, trustedProxies: string[], peer: string, headers: Record<string, string>, expect: { ip: string, forwarded: string[]|null, host: string, protocol: string } }[] }}
 */
const CASES = JSON.parse(readFileSync(new URL('./fixtures/proxy-cases.json', import.meta.url), 'utf8'));
const TRACE = '4bf92f3577b34da6a3ce929d0e0e4736';

/** @param {string[]} trustedProxies */
function echoApp(trustedProxies) {
  const app = Fastify({ ...requestOptions({ trustedProxies, logLevel: 'silent' }) });
  registerRequestContext(app, { trustedProxies });
  app.get('/', async (request) => ({ ip: request.ip, ips: request.ips ?? null, host: request.host, protocol: request.protocol, headers: request.headers, traceId: RequestContext.get()?.traceId }));
  return app;
}

for (const c of CASES.requests) {
  test(`proxy case: ${c.name}`, async () => {
    const seen = (await echoApp(c.trustedProxies).inject({ url: '/', headers: { host: 'real.test', traceparent: `00-${TRACE}-00f067aa0ba902b7-01`, ...c.headers }, remoteAddress: c.peer })).json();
    assert.deepEqual({ ip: seen.ip, host: seen.host, protocol: seen.protocol }, { ip: c.expect.ip, host: c.expect.host, protocol: c.expect.protocol });
    if (c.trustedProxies.length) assert.deepEqual(seen.ips, [c.peer, ...[...(c.expect.forwarded ?? [])].reverse()], 'nothing the client wrote survives in ips');
    assert.equal(seen.headers['x-forwarded-for'], c.expect.forwarded?.join(', '), 'the header holds the vouched entries only');
    if (!c.expect.forwarded) for (const name of ['x-forwarded-host', 'x-forwarded-proto']) assert.equal(seen.headers[name], undefined, name);

    const proxies = new ProxyChain(c.trustedProxies);
    assert.equal(proxies.clientAddress(c.headers['x-forwarded-for'], c.peer), c.expect.ip, 'the same answer without Fastify');
    assert.equal(seen.traceId === TRACE, proxies.trusts(c.peer), 'an inbound trace is continued for a listed peer only');
  });
}

test('requestOptions: repeated X-Forwarded-For lines on a real socket count as one list', async (t) => {
  const app = echoApp(['127.0.0.1']);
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

test('ProxyChain: a socket without an address (unix socket, already closed) is never a listed proxy', () => {
  const proxies = new ProxyChain(['127.0.0.1']);
  for (const peer of [undefined, null, '']) {
    assert.equal(proxies.trusts(peer), false);
    assert.equal(proxies.chain('203.0.113.9', peer), null);
  }
});

test('a service that forgets the option does not start', () => {
  for (const bad of [undefined, null, true, 1, '10.0.0.1']) {
    assert.throws(() => requestOptions(/** @type {any} */ ({ trustedProxies: bad })), TypeError, String(bad));
    assert.throws(() => registerRequestContext(Fastify(), /** @type {any} */ ({ trustedProxies: bad })), TypeError, String(bad));
  }
});

test('parseTrustedProxies: canonical list, refuses what is no address or range or trusts strangers', () => {
  const parse = (/** @type {Record<string, string>} */ env) => parseTrustedProxies(new EnvReader(env));
  assert.deepEqual(parse({}), []);
  for (const [given, canonical] of CASES.lists.valid) assert.deepEqual(parse({ TRUSTED_PROXIES: given.join(' , ') }), canonical);
  for (const bad of CASES.lists.invalid) {
    assert.throws(() => new ProxyChain([bad]), ProxyListError, bad);
    assert.throws(() => parse({ TRUSTED_PROXIES: `127.0.0.1,${bad}` }), (e) => e instanceof ConfigError && e.message.startsWith('TRUSTED_PROXIES: '), bad);
  }
  assert.throws(() => parse({ TRUSTED_PROXIES: 'atc-gateway' }), /host names are not resolved/);
});

test('parseTrustedProxies: a leftover TRUST_PROXY or TRUST_PROXY_HOPS names its replacement', () => {
  const parse = (/** @type {Record<string, string>} */ env) => parseTrustedProxies(new EnvReader(env));
  for (const [name, value] of [['TRUST_PROXY', 'true'], ['TRUST_PROXY', 'false'], ['TRUST_PROXY_HOPS', '1'], ['TRUST_PROXY_HOPS', '0']]) {
    assert.throws(() => parse({ [name]: value, TRUSTED_PROXIES: '127.0.0.1' }), (e) => e instanceof ConfigError && e.message.startsWith(`${name} is no longer supported`) && /TRUSTED_PROXIES/.test(e.message));
  }
});
