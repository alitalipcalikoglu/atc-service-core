import { createHash } from 'node:crypto';

/**
 * `Idempotency-Key` for POST writes, the same way in every service. A client that may retry a
 * POST (timeout, lost connection) sends a key of its choosing; the first request runs and its 2xx
 * JSON answer is stored for `ttlMs`; a repeat with the same key and the same request answers the
 * stored response again with `Idempotent-Replayed: true` instead of running twice. The same key
 * with a different method, path or body is `409 IDEMPOTENCY_MISMATCH`; a repeat while the first is
 * still running is `409 IDEMPOTENCY_IN_PROGRESS`. Non-2xx answers are not stored, so a failed request
 * can be retried with the same key.
 *
 * Opt-in per route: only routes declared with `config: { idempotent: true }` take part. A route
 * whose answer carries a secret (token, TOTP secret, recovery codes, signed URL, API key) must never
 * opt in, because the stored answer would be served again. Keys are scoped per caller identity: the
 * API key id plus `subjectOf(request)` (by default the `X-Actor` header and a hash of an
 * `X-Access-Token` / `Authorization` end-user token), so another person on the same key is never
 * served someone else's stored answer. A service whose callers are sessions rather than API keys
 * (end-user routes behind a cookie, the console) passes `identityOf(request)` returning the session's
 * stable id — the identity the stored answer is scoped to. Requests without the header, without an
 * identity or with a streamed body are left alone.
 *
 * Rows live in the service's own SQLite file (`service_idempotency`, created on first use, outside
 * the service's migrations), so several processes on one database share them.
 */
export class Idempotency {
  static HEADER = 'idempotency-key';
  static REPLAYED = 'idempotent-replayed';
  static KEY = /^[A-Za-z0-9._:-]{8,255}$/;
  static TTL_MS = 24 * 3_600_000;
  /** A row still "in progress" after this long belongs to a request that died; it may be taken over. */
  static STALE_MS = 120_000;
  /** Expired rows are deleted by a write, at most this often; the first write after a start always does it. */
  static PURGE_EVERY_MS = 600_000;

  /**
   * @param {object} o
   * @param {import('node:sqlite').DatabaseSync} o.raw  The service database connection.
   * @param {number} [o.ttlMs]
   * @param {() => number} [o.now]
   * @param {(request: import('fastify').FastifyRequest) => string} [o.subjectOf]  Who is calling beyond the API key.
   * @param {(request: import('fastify').FastifyRequest) => string|null} [o.identityOf]  The caller identity rows are
   *   scoped to; default: the authenticated API key's id (`request.apiKey.id` or `request.apiKeyId`). A
   *   session-based service returns its session or user id here; `null` leaves the request alone.
   */
  constructor({ raw, ttlMs = Idempotency.TTL_MS, now = Date.now, subjectOf = Idempotency.defaultSubject, identityOf = Idempotency.apiKeyIdentity }) {
    this.subjectOf = subjectOf;
    this.identityOf = identityOf;
    this.ttlMs = ttlMs;
    this.now = now;
    this.purgedAt = -Infinity;
    raw.exec(`CREATE TABLE IF NOT EXISTS service_idempotency (
      key_id TEXT NOT NULL, idem_key TEXT NOT NULL, request_hash TEXT NOT NULL,
      state TEXT NOT NULL, status INTEGER, content_type TEXT, body TEXT, created_at INTEGER NOT NULL,
      PRIMARY KEY (key_id, idem_key)
    ) WITHOUT ROWID`);
    this.stmt = {
      get: raw.prepare('SELECT request_hash, state, status, content_type, body, created_at FROM service_idempotency WHERE key_id = ? AND idem_key = ?'),
      start: raw.prepare("INSERT INTO service_idempotency (key_id, idem_key, request_hash, state, created_at) VALUES (?, ?, ?, 'running', ?) ON CONFLICT DO NOTHING"),
      done: raw.prepare("UPDATE service_idempotency SET state = 'done', status = ?, content_type = ?, body = ? WHERE key_id = ? AND idem_key = ?"),
      drop: raw.prepare('DELETE FROM service_idempotency WHERE key_id = ? AND idem_key = ?'),
      purge: raw.prepare('DELETE FROM service_idempotency WHERE created_at < ?'),
    };
  }

  /**
   * Install the hooks on a Fastify instance (before its routes are declared).
   * @param {import('fastify').FastifyInstance} app
   * @param {{ raw: import('node:sqlite').DatabaseSync, ttlMs?: number, now?: () => number, subjectOf?: (request: import('fastify').FastifyRequest) => string, identityOf?: (request: import('fastify').FastifyRequest) => string|null }} o
   */
  static register(app, o) {
    const idem = new Idempotency(o);
    app.addHook('preHandler', async (request, reply) => { if (idem.#before(request, reply)) return reply; });
    app.addHook('onSend', async (request, reply, payload) => { idem.#after(request, reply, payload); return payload; });
    return idem;
  }

  /** The default identity: the authenticated API key's id. @param {import('fastify').FastifyRequest} request */
  static apiKeyIdentity(request) {
    const r = /** @type {any} */ (request);
    const id = r.apiKey?.id ?? r.apiKeyId;
    return typeof id === 'string' && id ? id : null;
  }

  /**
   * The person behind a request on a shared key: the console's `X-Actor`, and a hash of an end-user
   * access token (`X-Access-Token`), never the token itself.
   * @param {import('fastify').FastifyRequest} request
   */
  static defaultSubject(request) {
    const actor = request.headers['x-actor'];
    const token = request.headers['x-access-token'];
    return `${typeof actor === 'string' ? actor : ''}|${typeof token === 'string' ? createHash('sha256').update(token).digest('hex') : ''}`;
  }

  /**
   * Canonical bytes of a parsed request body for the request fingerprint: object keys sorted
   * recursively so `{"a":1,"b":2}` and `{"b":2,"a":1}` are the same request, raw bodies (Buffer or
   * string from a custom parser) hashed as their own bytes rather than `JSON.stringify`'s view of
   * them.
   * @param {unknown} body
   * @returns {string|Buffer}
   */
  static canonical(body) {
    if (Buffer.isBuffer(body)) return body;
    if (typeof body === 'string') return body;
    return JSON.stringify(Idempotency.#sorted(body ?? null));
  }

  /** @param {unknown} value @returns {unknown} */
  static #sorted(value) {
    if (Array.isArray(value)) return value.map((v) => Idempotency.#sorted(v));
    if (value && typeof value === 'object') {
      /** @type {Record<string, unknown>} */
      const out = {};
      for (const key of Object.keys(value).sort()) out[key] = Idempotency.#sorted(/** @type {Record<string, unknown>} */ (value)[key]);
      return out;
    }
    return value;
  }

  /**
   * @param {import('fastify').FastifyRequest} request @param {import('fastify').FastifyReply} reply
   * @returns {boolean} true when this hook answered the request (replay or refusal)
   */
  #before(request, reply) {
    if (request.method !== 'POST') return false;
    const header = request.headers[Idempotency.HEADER];
    if (header === undefined) return false;
    if (/** @type {any} */ (request.routeOptions?.config)?.idempotent !== true) return false;
    const identity = this.identityOf(request);
    const keyId = identity ? `${identity}|${this.subjectOf(request)}` : null;
    const body = /** @type {any} */ (request.body);
    if (!keyId || (body && typeof body.pipe === 'function')) return false;
    if (typeof header !== 'string' || !Idempotency.KEY.test(header)) {
      reply.code(400).send({ error: { code: 'INVALID_IDEMPOTENCY_KEY', message: 'Idempotency-Key must be 8-255 characters of A-Z a-z 0-9 . _ : -' } });
      return true;
    }
    const hash = createHash('sha256').update(`${request.method} ${request.url}\n`).update(Idempotency.canonical(body)).digest('hex');
    const now = this.now();
    let row = /** @type {any} */ (this.stmt.get.get(keyId, header));
    if (row && (row.created_at < now - this.ttlMs || (row.state === 'running' && row.created_at < now - Idempotency.STALE_MS))) {
      this.stmt.drop.run(keyId, header);
      row = undefined;
    }
    if (!row) {
      if (Number(this.stmt.start.run(keyId, header, hash, now).changes) === 1) {
        /** @type {any} */ (request).idempotency = { keyId, key: header };
        // By time, not by a count of writes: a quiet service, or one that restarts often, would never reach
        // the count and keep stored answers for good.
        if (now - this.purgedAt >= Idempotency.PURGE_EVERY_MS) {
          this.purgedAt = now;
          this.stmt.purge.run(now - this.ttlMs);
        }
        return false;
      }
      row = /** @type {any} */ (this.stmt.get.get(keyId, header));
      // Lost the insert race and the winner already finished and was purged (or expired) between
      // our two statements: nothing to compare against, let this request run as a first call.
      if (!row) return false;
    }
    if (row.request_hash !== hash) {
      reply.code(409).send({ error: { code: 'IDEMPOTENCY_MISMATCH', message: 'this Idempotency-Key was used for a different request' } });
    } else if (row.state !== 'done') {
      reply.code(409).send({ error: { code: 'IDEMPOTENCY_IN_PROGRESS', message: 'a request with this Idempotency-Key is still running; retry shortly' } });
    } else {
      reply.code(Number(row.status)).header(Idempotency.REPLAYED, 'true').type(row.content_type).send(row.body);
    }
    return true;
  }

  /**
   * @param {import('fastify').FastifyRequest} request @param {import('fastify').FastifyReply} reply @param {unknown} payload
   */
  #after(request, reply, payload) {
    const own = /** @type {any} */ (request).idempotency;
    if (!own) return;
    /** @type {any} */ (request).idempotency = null;
    const type = String(reply.getHeader('content-type') ?? '');
    const ok = reply.statusCode >= 200 && reply.statusCode < 300 && (typeof payload === 'string' || payload === undefined || payload === null) && (type === '' || type.includes('json'));
    if (ok) this.stmt.done.run(reply.statusCode, type || 'application/json; charset=utf-8', typeof payload === 'string' ? payload : '', own.keyId, own.key);
    else this.stmt.drop.run(own.keyId, own.key);
  }
}
