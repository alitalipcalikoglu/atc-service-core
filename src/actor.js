import { createHmac, timingSafeEqual } from 'node:crypto';
import { AuditClient } from './audit-client.js';

/**
 * Refusal of a request whose key acts for people but does not prove for whom.
 * `ACTOR_REQUIRED` (400): the name or its signature is missing or malformed.
 * `ACTOR_SIGNATURE_INVALID` (403): the signature does not verify (wrong key, person, API key or
 * service, or outside the time window).
 */
export class ActorError extends Error {
  static STATUS = Object.freeze({ ACTOR_REQUIRED: 400, ACTOR_SIGNATURE_INVALID: 403 });

  /** @param {keyof typeof ActorError.STATUS} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.name = 'ActorError';
    this.code = code;
    this.statusCode = ActorError.STATUS[code];
  }
}

/** @typedef {{ actor: string, keyId: string, audience: string, role?: string }} ActorClaims */

/**
 * Signed actor token: how a key in `ACTOR_KEYS` (the admin console) proves that the person named in
 * `X-Actor` was really the one signed in, rather than any holder of the key choosing a name. The
 * signer sends `X-Actor-Signature: t=<ms>[,r=<role>],v1=<hex>`, an HMAC-SHA256 under the
 * `ACTOR_SIGNING_KEY` both sides hold, over the person, the API key id, the service the request goes
 * to (`audience`, its service id such as `atc-flags`), the time and, when given, the person's role. It
 * is good for five minutes either way.
 *
 * The audience is what keeps a token at the service it was made for: the same console key id is
 * known to several services, so without it a token seen by one could be replayed at another that
 * shares the signing key. Two instances of one service need different signing keys to be told apart.
 * Within its window a token is not bound to one request: whoever holds both it and the API key can
 * send another request as the same person to the same service.
 */
export class ActorToken {
  static ACTOR_HEADER = 'x-actor';
  static HEADER = 'x-actor-signature';
  static WINDOW_MS = 300_000;
  static NAME = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,63}$/;
  static ROLE = /^[a-z]{1,16}$/;
  static #ID = /^[A-Za-z0-9_-]{1,64}$/;
  static #VALUE = /^t=(\d{1,16}),(?:r=([a-z]{1,16}),)?v1=([0-9a-f]{64})$/;

  /**
   * @param {string} secret
   * @param {ActorClaims & { at?: number }} claims
   * @returns {string} The `X-Actor-Signature` value.
   */
  static sign(secret, { actor, keyId, audience, role, at = Date.now() }) {
    // Every field is one line of the signed text, so none may bring its own line break.
    if (!ActorToken.NAME.test(actor)) throw new TypeError('actor must match [A-Za-z0-9][A-Za-z0-9._@-]{0,63}');
    if (!ActorToken.#ID.test(keyId) || !ActorToken.#ID.test(audience)) throw new TypeError('keyId and audience must match [A-Za-z0-9_-]{1,64}');
    if (role !== undefined && !ActorToken.ROLE.test(role)) throw new TypeError('role must match [a-z]{1,16}');
    if (!Number.isSafeInteger(at) || at < 0) throw new TypeError('at must be epoch milliseconds');
    return `t=${at},${role ? `r=${role},` : ''}v1=${ActorToken.#mac(secret, { actor, keyId, audience, role }, at).toString('hex')}`;
  }

  /**
   * Both headers for one outgoing request.
   * @param {string} secret @param {ActorClaims & { at?: number }} claims
   * @returns {{ 'x-actor': string, 'x-actor-signature': string }}
   */
  static headers(secret, claims) {
    return { 'x-actor': claims.actor, 'x-actor-signature': ActorToken.sign(secret, claims) };
  }

  /** Whether a header value has the shape of a signature at all. @param {unknown} header @returns {header is string} */
  static wellFormed(header) {
    return typeof header === 'string' && ActorToken.#VALUE.test(header);
  }

  /**
   * @param {string} secret @param {string|undefined} header
   * @param {{ actor: string, keyId: string, audience: string, now?: number }} expected
   * @returns {{ role: string|null }|null} The verified claims, or null when the signature is missing, stale or wrong.
   */
  static verify(secret, header, { actor, keyId, audience, now = Date.now() }) {
    const m = typeof header === 'string' ? ActorToken.#VALUE.exec(header) : null;
    if (!m) return null;
    const at = Number(m[1]);
    if (Math.abs(now - at) > ActorToken.WINDOW_MS) return null;
    const expected = ActorToken.#mac(secret, { actor, keyId, audience, role: m[2] }, at);
    return timingSafeEqual(expected, Buffer.from(m[3], 'hex')) ? { role: m[2] ?? null } : null;
  }

  /** @param {string} secret @param {ActorClaims} claims @param {number} at */
  static #mac(secret, { actor, keyId, audience, role }, at) {
    return createHmac('sha256', secret).update(['atc-actor', audience, actor, keyId, at, role ?? ''].join('\n')).digest();
  }
}

/**
 * Who a request is attributed to. Normally the calling API key. A key listed in `ACTOR_KEYS` acts for
 * people: it must name the person in `X-Actor` and prove the name with an {@link ActorToken}, and is
 * refused with an {@link ActorError} otherwise; it is never silently taken for the key itself. For
 * every other key the two headers are ignored, so a service key can never speak for someone.
 *
 * Use one instance per service: {@link hook} after the API-key hook refuses unproven writes before
 * validation and before a stored `Idempotency-Key` answer could be replayed, {@link of} names the
 * actor in handlers, {@link auditHook} puts the person into the audit event. A request is verified
 * once, on first use, so a slow upload does not outlive its signature.
 */
export class Actor {
  static #SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

  /** @type {WeakMap<object, { keyId: string, person: string|null, role: string|null }>} */
  #resolved = new WeakMap();

  /**
   * @param {object} o
   * @param {string} o.service  This service's id (`atc-content`), the audience a signature must name.
   * @param {{ keys: readonly string[], signingKey: string|null }} o.actors  From `parseActors`.
   * @param {() => number} [o.now]
   */
  constructor({ service, actors, now = Date.now }) {
    if (actors.keys.length && !actors.signingKey) throw new TypeError('Actor needs a signing key when keys act for people');
    this.service = service;
    this.keys = new Set(actors.keys);
    this.signingKey = actors.signingKey ?? '';
    this.now = now;
  }

  /**
   * Fastify hook (`onRequest`, after the API-key hook): a write by a key that acts for people needs a
   * proven person. Reads are not attributed to anyone and pass; a handler that calls {@link of} on
   * a read still gets the refusal.
   * @param {import('fastify').FastifyRequest} request
   */
  hook = async (request) => {
    if (!Actor.#SAFE_METHODS.has(request.method)) this.identify(request);
  };

  /**
   * The caller of a request: its key, and for a key that acts for people the proven person and the
   * role signed with the name (`null` when none was signed). `null` without an API key.
   * @param {import('fastify').FastifyRequest} request
   * @returns {{ keyId: string, person: string|null, role: string|null }|null}
   */
  identify(request) {
    const keyId = Actor.#keyId(request);
    if (keyId === null) return null;
    let who = this.#resolved.get(request);
    if (!who) {
      who = this.keys.has(keyId) ? this.#person(request, keyId) : { keyId, person: null, role: null };
      this.#resolved.set(request, who);
    }
    return who;
  }

  /** The name a record carries: the person, else the key id, `anonymous` without a key. @param {import('fastify').FastifyRequest} request */
  of(request) {
    const who = this.identify(request);
    return who ? who.person ?? who.keyId : 'anonymous';
  }

  /**
   * The audit `onSend` hook, with the proven person as the event's actor (`{ type: 'admin', id }`)
   * and the calling key kept as `meta.via`. A request refused for its actor is recorded under the key.
   * @param {AuditClient|undefined} client
   * @returns {import('fastify').onSendAsyncHookHandler}
   */
  auditHook(client) {
    const plain = AuditClient.hook(client);
    const actor = this;
    return async function auditOnSend(request, reply, payload) {
      const who = actor.#identifyOrNull(request);
      if (!client || !who?.person) return plain.call(this, request, reply, payload);
      const { person, keyId } = who;
      const named = /** @type {AuditClient} */ (/** @type {unknown} */ ({
        get enabled() { return client.enabled; },
        record: (/** @type {import('./audit-client.js').AuditEvent} */ e) => client.record({ ...e, actor: { type: 'admin', id: person }, meta: { ...e.meta, via: keyId } }),
      }));
      return AuditClient.hook(named).call(this, request, reply, payload);
    };
  }

  /** @param {import('fastify').FastifyRequest} request */
  #identifyOrNull(request) {
    try {
      return this.identify(request);
    } catch {
      return null; // the request was already answered with this refusal, or never needed an actor
    }
  }

  /** @param {import('fastify').FastifyRequest} request @param {string} keyId */
  #person(request, keyId) {
    const person = request.headers[ActorToken.ACTOR_HEADER];
    const signature = request.headers[ActorToken.HEADER];
    if (typeof person !== 'string' || !ActorToken.NAME.test(person)) throw new ActorError('ACTOR_REQUIRED', 'this key acts for people (ACTOR_KEYS) and must name the person in X-Actor');
    if (!ActorToken.wellFormed(signature)) throw new ActorError('ACTOR_REQUIRED', 'X-Actor must be signed: X-Actor-Signature: t=<ms>[,r=<role>],v1=<hmac>');
    const claims = ActorToken.verify(this.signingKey, signature, { actor: person, keyId, audience: this.service, now: this.now() });
    if (!claims) throw new ActorError('ACTOR_SIGNATURE_INVALID', 'X-Actor-Signature does not verify for this person, key and service, or is older than five minutes');
    return { keyId, person, role: claims.role };
  }

  /** @param {import('fastify').FastifyRequest} request @returns {string|null} */
  static #keyId(request) {
    const r = /** @type {{ apiKey?: { id?: string }|null, apiKeyId?: string }} */ (/** @type {unknown} */ (request));
    return r.apiKey?.id || r.apiKeyId || null;
  }
}
