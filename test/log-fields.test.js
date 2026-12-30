import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { ConsoleLogger } from '../src/console-logger.js';
import { registerRequestContext, requestOptions } from '../src/fastify-helpers.js';
import { Ids } from '../src/ids.js';
import { LogFields } from '../src/log-fields.js';
import { ServiceClientError } from '../src/service-client.js';

/** A service's app with its real logger, and what that logger wrote. @param {import('node:test').TestContext} t */
function loggedApp(t) {
  const options = requestOptions({ trustedProxies: [] });
  const lines = t.mock.method(/** @type {any} */ (options.logger).stream, 'write', () => true).mock;
  const app = Fastify(options);
  registerRequestContext(app, { trustedProxies: [] });
  t.after(() => app.close());
  return { app, text: () => lines.calls.map((/** @type {any} */ c) => String(c.arguments[0])).join('') };
}

test('request log: the route pattern with generated ids, never the query, a parameter or an unmatched path', async (t) => {
  const { app, text } = loggedApp(t);
  app.get('/v1/unsubscribe/:token', async () => 'ok');
  app.get('/v1/files/:id/download', async () => 'ok');
  app.get('/v1/codes/:code([a-z]+)', async () => 'ok');
  app.get('/raw/*', async () => 'ok');
  const id = Ids.create('fil');
  for (const url of ['/v1/unsubscribe/SECRET?a=SECRET', `/v1/files/${id}/download?ticket=SECRET`, '/v1/files/SECRET/download', '/v1/codes/secret', '/raw/SECRET/a@SECRET.example', '/nope/SECRET?q=SECRET', '/%zz/SECRET']) {
    await app.inject({ url });
  }
  assert.doesNotMatch(text(), /SECRET/i);
  const urls = text().trim().split('\n').map((/** @type {string} */ l) => JSON.parse(l).req?.url).filter(Boolean);
  assert.deepEqual(urls.slice(0, 5), ['/v1/unsubscribe/:token', `/v1/files/${id}/download`, '/v1/files/:id/download', '/v1/codes/:code([a-z]+)', '/raw/*']);
  assert.equal(urls[5], LogFields.NO_ROUTE);
});

test('request log: a double reply and an unhandled error name the route only', async (t) => {
  const { app, text } = loggedApp(t);
  app.get('/twice/:token', async (_request, reply) => { reply.raw.end('x'); reply.hijack(); });
  app.get('/late/:token', (_request, reply) => { reply.raw.writeHead(200); reply.raw.end(); reply.send('again'); });
  app.get('/boom/:token', async (request) => { throw Object.assign(new Error(`no answer from https://user:SECRET@host.example:8443/hook/SECRET?sig=SECRET for SECRET@mail.example`), { config: { key: 'SECRET' }, params: request.params }); });
  for (const url of ['/twice/SECRET', '/late/SECRET', '/boom/SECRET']) await app.inject({ url });
  assert.doesNotMatch(text(), /SECRET/);
  assert.match(text(), /https:\/\/host\.example:8443\/…/, 'the host that failed stays readable');
  assert.match(text(), /did you forget to \\"return reply\\" in \\"\/…\\" \(GET\)/);
});

test('LogFields.text cuts what carries data and keeps the rest', () => {
  for (const [text, want] of [
    ['connect ECONNREFUSED 127.0.0.1:3000', 'connect ECONNREFUSED 127.0.0.1:3000'],
    ['at f (file:///srv/node_modules/@atc-web/atc-service-core/src/http.js:10:5)', 'at f (file:///srv/node_modules/@atc-web/atc-service-core/src/http.js:10:5)'],
    ['Failed to parse URL from https://hooks.example/T0/B0/tok', 'Failed to parse URL from https://hooks.example/…'],
    ['Route GET:/v1/unsubscribe/tok not found', 'Route GET:/… not found'],
    ["ENOENT: no such file or directory, open '/srv/data/a.db'", "ENOENT: no such file or directory, open '/srv/data/a.db'"],
    ['GET /v1/files?token=abc&x=1 failed', 'GET /v1/files?… failed'],
    ['550 <ali.veli+x@mail.example> unknown', '550 <…> unknown'],
    ['no suppression for ali%40mail.example', 'no suppression for …'],
    ['sent Authorization: Bearer abc.def', 'sent Authorization: Bearer …'],
  ]) assert.equal(LogFields.text(text), want);
  /** @type {any} */ let parse;
  try { JSON.parse('{"password": hunter2}'); } catch (err) { parse = err; }
  assert.doesNotMatch(LogFields.text(parse.message), /hunter2/);
});

test('LogFields.text stays fast on hostile input', () => {
  for (const unit of ['a', '"', '?a', '@', 'a@', 'http://', '%40', '"/', 'GET:/', 'bearer ', '" is not valid JSON']) {
    const started = performance.now();
    LogFields.text(unit.repeat(200_000));
    assert.ok(performance.now() - started < 500, JSON.stringify(unit));
  }
});

test('LogFields.error keeps type, texts, technical fields and causes; other properties and response bodies stay out', () => {
  const cause = Object.assign(new Error('getaddrinfo ENOTFOUND mail.example'), { code: 'ENOTFOUND', hostname: 'SECRET' });
  const err = new ServiceClientError('atc-media answered 422 BAD: no a@SECRET.example', { code: 'BAD', status: 422, body: { email: 'SECRET' }, retryable: false, cause });
  const out = /** @type {any} */ (LogFields.error(err));
  assert.doesNotMatch(JSON.stringify(out), /SECRET/);
  assert.deepEqual([out.type, out.code, out.status, out.statusCode, out.cause.code, out.cause.type], ['ServiceClientError', 'BAD', 422, 502, 'ENOTFOUND', 'Error']);
  /** @type {any} */ const loop = new Error('loop');
  loop.cause = loop;
  assert.ok(JSON.stringify(LogFields.error(loop)).length < 50_000, 'a cause that points at itself ends');
  assert.deepEqual([LogFields.error('to a@b.example'), LogFields.error(null), LogFields.error(7)], ['to …', null, 7]);
});

test('ConsoleLogger writes errors as LogFields allows, message and stack included', (t) => {
  const out = t.mock.method(console, 'error', () => {});
  new ConsoleLogger().error({ err: Object.assign(new Error('refused a@SECRET.example'), { body: 'SECRET' }), error: 'https://h.example/SECRET', job: 'j1' }, 'failed');
  const line = String(out.mock.calls[0].arguments[0]);
  assert.doesNotMatch(line, /SECRET/);
  assert.deepEqual([JSON.parse(line).err.message, JSON.parse(line).error, JSON.parse(line).job], ['refused …', 'https://h.example/…', 'j1']);
});
