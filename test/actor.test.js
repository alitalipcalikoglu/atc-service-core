import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Actor, ActorError, ActorToken } from '../src/actor.js';
import { ApiKeyAuth } from '../src/api-key-auth.js';
import { AuditClient } from '../src/audit-client.js';
import { ConfigError, EnvReader, parseActors } from '../src/config.js';
import { createErrorHandler } from '../src/fastify-helpers.js';
import { Idempotency } from '../src/idempotency.js';

const KEY = 's'.repeat(64);
const CONSOLE = 'c'.repeat(40);
const SHOP = 'd'.repeat(40);
const NOW = 1_800_000_000_000;
const claims = { actor: 'ada', keyId: 'atc-console', audience: 'atc-content' };

test('ActorToken: signs and verifies person, key, service, time and role; any other one is refused', () => {
  const token = ActorToken.sign(KEY, { ...claims, at: NOW, role: 'viewer' });
  assert.match(token, /^t=\d+,r=viewer,v1=[0-9a-f]{64}$/);
  const ok = { ...claims, now: NOW };
  assert.deepEqual(ActorToken.verify(KEY, token, ok), { role: 'viewer' });
  assert.deepEqual(ActorToken.verify(KEY, ActorToken.sign(KEY, { ...claims, at: NOW }), ok), { role: null });
  assert.equal(ActorToken.verify(KEY, token, { ...ok, audience: 'atc-flags' }), null, 'a token for one service is worthless at another');
  assert.equal(ActorToken.verify(KEY, token, { ...ok, actor: 'bob' }), null);
  assert.equal(ActorToken.verify(KEY, token, { ...ok, keyId: 'other' }), null);
  assert.equal(ActorToken.verify('x'.repeat(64), token, ok), null);
  assert.equal(ActorToken.verify(KEY, token.replace('r=viewer', 'r=admin'), ok), null, 'the role cannot be raised');
  assert.equal(ActorToken.verify(KEY, token.replace('r=viewer,', ''), ok), null, 'nor dropped');
  assert.ok(ActorToken.verify(KEY, token, { ...ok, now: NOW + ActorToken.WINDOW_MS }));
  assert.equal(ActorToken.verify(KEY, token, { ...ok, now: NOW + ActorToken.WINDOW_MS + 1 }), null, 'stale');
  assert.equal(ActorToken.verify(KEY, token, { ...ok, now: NOW - ActorToken.WINDOW_MS - 1 }), null, 'from the future');
  for (const bad of [undefined, '', 't=1', `t=${NOW},v1=zz`, `${token},v1=00`]) assert.equal(ActorToken.verify(KEY, bad, ok), null);
});

test('ActorToken.sign refuses fields that could shift the signed lines', () => {
  assert.throws(() => ActorToken.sign(KEY, { ...claims, actor: 'ada\natc-console' }), TypeError);
  assert.throws(() => ActorToken.sign(KEY, { ...claims, audience: '' }), TypeError);
  assert.throws(() => ActorToken.sign(KEY, { ...claims, role: 'Admin' }), TypeError);
});

test('parseActors: both or neither, known keys, a signing key of its own', () => {
  const keys = [{ id: 'atc-console', secret: CONSOLE }];
  const parse = (/** @type {Record<string, string>} */ env) => parseActors(new EnvReader(env), keys);
  assert.deepEqual(parse({}), { keys: [], signingKey: null });
  assert.deepEqual(parse({ ACTOR_KEYS: 'atc-console', ACTOR_SIGNING_KEY: KEY }), { keys: ['atc-console'], signingKey: KEY });
  for (const env of [{ ACTOR_KEYS: 'atc-console' }, { ACTOR_SIGNING_KEY: KEY }, { ACTOR_KEYS: 'nobody', ACTOR_SIGNING_KEY: KEY }, { ACTOR_KEYS: 'atc-console', ACTOR_SIGNING_KEY: 'short' }, { ACTOR_KEYS: 'atc-console', ACTOR_SIGNING_KEY: CONSOLE }]) {
    assert.throws(() => parse(/** @type {any} */ (env)), ConfigError, JSON.stringify(env));
  }
});

/** @param {{ now?: () => number }} [o] */
async function buildApp({ now = () => NOW } = {}) {
  /** @type {any[]} */
  const events = [];
  const audit = /** @type {AuditClient} */ (/** @type {unknown} */ ({ enabled: true, record: (/** @type {any} */ e) => events.push(e) }));
  const app = Fastify({ logger: false });
  const actor = new Actor({ service: 'atc-content', actors: { keys: ['atc-console'], signingKey: KEY }, now });
  app.setErrorHandler(createErrorHandler(/** @type {any} */ (class extends Error {})));
  app.addHook('onSend', actor.auditHook(audit));
  await app.register(async (api) => {
    api.addHook('onRequest', new ApiKeyAuth([{ id: 'atc-console', secret: CONSOLE }, { id: 'shop', secret: SHOP }]).hook);
    api.addHook('onRequest', actor.hook);
    Idempotency.register(/** @type {any} */ (api), { raw: new DatabaseSync(':memory:') });
    const schema = { body: { type: 'object', required: ['v'] } };
    api.post('/items', { schema, config: /** @type {any} */ ({ idempotent: true, audit: AuditClient.route('atc-content.item.create') }) }, async (r) => ({ by: actor.of(r), role: actor.identify(r)?.role ?? null }));
    api.get('/items', async () => ({ items: [] }));
    api.get('/mine', async (r) => ({ by: actor.of(r) }));
  });
  app.get('/public', async (r) => ({ by: actor.of(r) }));
  const post = (/** @type {string} */ key, /** @type {Record<string, string>} */ headers = {}, /** @type {object} */ payload = { v: 1 }) => app.inject({ method: 'POST', url: '/items', headers: { authorization: `Bearer ${key}`, ...headers }, payload });
  return { app, events, post };
}

const signed = (/** @type {object} */ over = {}) => ActorToken.headers(KEY, { ...claims, at: NOW, ...over });
const refusal = (/** @type {{ statusCode: number, json: () => any }} */ res) => [res.statusCode, res.json().error?.code];

test('Actor: a key that acts for people is refused without a proven person instead of becoming the key', async () => {
  const { post } = await buildApp();
  assert.deepEqual(refusal(await post(CONSOLE)), [400, 'ACTOR_REQUIRED'], 'missing');
  assert.deepEqual(refusal(await post(CONSOLE, { ...signed(), 'x-actor': 'no spaces allowed' })), [400, 'ACTOR_REQUIRED'], 'malformed');
  assert.deepEqual(refusal(await post(CONSOLE, { 'x-actor': 'ada' })), [400, 'ACTOR_REQUIRED'], 'unsigned');
  assert.deepEqual(refusal(await post(CONSOLE, { 'x-actor': 'ada', 'x-actor-signature': 'garbage' })), [400, 'ACTOR_REQUIRED']);
  assert.deepEqual(refusal(await post(CONSOLE, { ...signed(), 'x-actor': 'bob' })), [403, 'ACTOR_SIGNATURE_INVALID'], 'signed for someone else');
  assert.deepEqual(refusal(await post(CONSOLE, signed({ audience: 'atc-flags' }))), [403, 'ACTOR_SIGNATURE_INVALID'], 'replayed from another service');
  assert.deepEqual(refusal(await post(CONSOLE, {}, {})), [400, 'ACTOR_REQUIRED'], 'before body validation');
  assert.deepEqual((await post(CONSOLE, signed({ role: 'viewer' }))).json(), { by: 'ada', role: 'viewer' });
});

test('Actor: other keys never speak for a person, reads need no actor unless attributed, public routes are anonymous', async () => {
  const { app, post } = await buildApp();
  assert.deepEqual((await post(SHOP, signed())).json(), { by: 'shop', role: null });
  const get = (/** @type {string} */ url) => app.inject({ url, headers: { authorization: `Bearer ${CONSOLE}` } });
  assert.equal((await get('/items')).statusCode, 200);
  assert.deepEqual(refusal(await get('/mine')), [400, 'ACTOR_REQUIRED']);
  assert.deepEqual((await app.inject('/public')).json(), { by: 'anonymous' });
});

test('Actor: a stored Idempotency-Key answer is not replayed to someone who only claims the name', async () => {
  const { post } = await buildApp();
  const idem = { 'idempotency-key': 'same-key-1' };
  assert.equal((await post(CONSOLE, { ...signed(), ...idem })).statusCode, 200);
  assert.equal((await post(CONSOLE, { ...signed(), ...idem })).headers['idempotent-replayed'], 'true');
  assert.deepEqual(refusal(await post(CONSOLE, { 'x-actor': 'ada', ...idem })), [400, 'ACTOR_REQUIRED']);
});

test('Actor.auditHook: the proven person is the actor, a forged name is recorded as denied under the key', async () => {
  const { events, post } = await buildApp();
  await post(CONSOLE, signed());
  await post(CONSOLE, { ...signed(), 'x-actor': 'bob' });
  await post(SHOP);
  assert.deepEqual(events.map((e) => [e.outcome, e.actor, e.meta?.via]), [
    ['success', { type: 'admin', id: 'ada' }, 'atc-console'],
    ['denied', { type: 'apikey', id: 'atc-console' }, undefined],
    ['success', { type: 'apikey', id: 'shop' }, undefined],
  ]);
});

test('Actor: a request is verified on arrival, so its signature may expire while it runs', async () => {
  let at = NOW;
  const { post, events } = await buildApp({ now: () => { const v = at; at += ActorToken.WINDOW_MS * 2; return v; } });
  assert.deepEqual((await post(CONSOLE, signed())).json().by, 'ada');
  assert.equal(events[0].actor.id, 'ada');
});

test('Actor refuses to be built without a signing key for its keys', () => {
  assert.throws(() => new Actor({ service: 'x', actors: { keys: ['k'], signingKey: null } }), TypeError);
  assert.equal(new ActorError('ACTOR_REQUIRED', 'm').statusCode, 400);
});
