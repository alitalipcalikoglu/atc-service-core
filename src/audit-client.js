import { Ids } from './ids.js';

/**
 * @typedef {{ warn: (obj: object, msg?: string) => void, error: (obj: object, msg?: string) => void }} AuditLogger
 * @typedef {{ type: string, id: string, name?: string }} AuditParty
 * @typedef {{ action: string, outcome?: 'success'|'failure'|'denied', actor?: AuditParty, target?: AuditParty, ip?: string, userAgent?: string, requestId?: string, meta?: object }} AuditEvent
 * @typedef {{ action: string, target?: (request: import('fastify').FastifyRequest, body: any) => AuditParty|null|undefined, meta?: (request: import('fastify').FastifyRequest, body: any) => object|undefined }} AuditRouteConfig
 * @typedef {object} OutboxSource
 *   A durable outbox this client drains instead of its in-memory buffer — see the `outbox`
 *   constructor option. The caller owns the table and inserts rows itself, in the same DB
 *   transaction as whatever business mutation the event describes (this client never writes to
 *   it, only reads and marks rows sent); this is what makes delivery survive a crash between
 *   commit and the network call, at the cost of at-least-once (not exactly-once) delivery — a row
 *   whose send succeeded but whose `markSent` never ran (a crash in between) is resent next flush.
 *   The audit service's own `UNIQUE(source, client_id)` on the posted event `id` is what makes that
 *   resend safe: same `id` every attempt (it's the row's stable primary key, generated once at
 *   insert), so a duplicate delivery is a no-op on the receiving end, not a duplicate record.
 * @property {(limit: number) => { id: string, at: number, payload: string }[]} pending
 *   Not-yet-sent rows, oldest first. `payload` is the `AuditEvent` fields (everything except `id`
 *   and `at`, which have their own columns) as a JSON string.
 * @property {(ids: string[]) => void} markSent Mark these ids delivered. Must be safe to call with
 *   ids already marked (a crash-and-retry can call it, or attempt to, more than once).
 * @property {() => void} [purge] Delete old sent rows per whatever retention window the caller
 *   configured; called once per flush tick. Optional — omit to keep every sent row forever.
 * @property {() => number} [count] Number of not-yet-sent rows, for `pendingCount()`. Optional — without
 *   it `pendingCount()` reports at most one batch's worth (what `pending(batchSize)` returns).
 */

/**
 * Forwards audit events to the audit service without ever slowing down or failing the business
 * request. Two source modes, chosen by which constructor option is set:
 *
 * - **buffer** (default): `record()` pushes into an in-memory array; a timer flushes it in batches,
 *   retried with backoff. Simple and enough for events with no durability requirement of their
 *   own — a crash between `record()` and the next flush loses that event, same as losing any other
 *   unpersisted in-memory state. This is every service's mode except where noted below.
 * - **outbox** (`{ outbox: OutboxSource }`): for events where losing one silently is not
 *   acceptable — the caller durably inserts the event into its own DB (in the same transaction as
 *   the business mutation the event is *about*, so the two can never disagree: commit lands both
 *   or neither, rollback leaves neither) and this client's timer drains that table instead of an
 *   in-memory buffer. `record()` is not used in this mode — inserting is the caller's job, exactly
 *   because it needs to happen inside a transaction this client has no part of.
 *
 * Either mode: dropped with a log line, not retried forever, when the target rejects a batch
 * outright (3xx, or 4xx other than 429) or the in-memory buffer is full; with no target configured
 * every call is a no-op.
 *
 * Shutdown: `drain({ timeoutMs })` keeps retrying with backoff until nothing is pending or the budget
 * is spent, then `close()` stops the timer and makes exactly one request per batch still pending, no
 * backoff, so it finishes inside any PM2 `kill_timeout`. The service's `forceExitMs` must leave room
 * for the drain budget; see the core README, "Shutdown order".
 */
export class AuditClient {
  static MAX_BUFFER = 5_000;
  static MAX_ATTEMPTS = 6;

  /**
   * @param {object} o
   * @param {{ url: string, apiKey: string }|null} o.target
   * @param {number} [o.flushMs]
   * @param {number} [o.batchSize]
   * @param {number} [o.timeoutMs]
   * @param {AuditLogger} [o.logger]
   * @param {typeof fetch} [o.fetch]
   * @param {(ms: number) => Promise<void>} [o.sleep]
   * @param {OutboxSource} [o.outbox] Switches this client to outbox mode — see the class doc.
   */
  constructor({ target, flushMs = 2_000, batchSize = 200, timeoutMs = 5_000, logger = console, fetch: fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), outbox }) {
    this.target = target ? { url: target.url.replace(/\/+$/, ''), apiKey: target.apiKey } : null;
    this.flushMs = flushMs;
    this.batchSize = batchSize;
    this.timeoutMs = timeoutMs;
    this.logger = logger;
    this.fetch = fetchImpl;
    this.sleep = sleep;
    this.outbox = outbox ?? null;
    /** @type {(AuditEvent & { id: string, at: string })[]} */
    this.buffer = [];
    /** @type {NodeJS.Timeout|null} */
    this.timer = null;
    this.flushing = false;
    this.stats = { recorded: 0, sent: 0, dropped: 0, failed: 0 };
  }

  get enabled() {
    return this.target !== null;
  }

  /**
   * Route config for {@link AuditClient.hook}: `config: { audit: AuditClient.route('atc-flags.flag.update', (r) => ({ type: 'flag', id: r.params.key })) }`.
   * @param {string} action
   * @param {AuditRouteConfig['target']} [target]
   * @param {AuditRouteConfig['meta']} [meta]
   * @returns {AuditRouteConfig}
   */
  static route(action, target, meta) {
    return { action, target, meta };
  }

  /**
   * Queue one event. Returns false when forwarding is disabled. Not for outbox mode — the whole
   * point of that mode is that the caller inserts the row itself, inside its own transaction; this
   * throws rather than silently accepting an event that would bypass that guarantee.
   * @param {AuditEvent} e
   */
  record(e) {
    if (this.outbox) throw new Error('AuditClient.record() is not used in outbox mode — insert into the outbox table directly, in the same transaction as the business mutation');
    if (!this.target) return false;
    if (this.buffer.length >= AuditClient.MAX_BUFFER) {
      this.buffer.shift();
      this.stats.dropped++;
      this.logger.warn({ buffered: this.buffer.length }, 'audit buffer full, dropping oldest event');
    }
    this.buffer.push({ id: Ids.create('aud'), at: new Date().toISOString(), ...e });
    this.stats.recorded++;
    return true;
  }

  /** Periodic flushing; the timer never keeps the process alive. */
  start() {
    if (!this.target || this.timer) return;
    this.timer = setInterval(() => { this.flush().catch(() => {}); }, this.flushMs);
    this.timer.unref();
  }

  /**
   * Send everything pending, batch by batch — from the outbox table in outbox mode, from the
   * in-memory buffer otherwise. A batch that keeps failing stays for the next flush, in either mode.
   * A concurrent flush (the timer firing while one runs) returns at once.
   */
  async flush() {
    return this.#flushAll({});
  }

  /** Events not yet delivered: the buffer length, or the outbox's `count()` (one batch at most without it). */
  pendingCount() {
    if (!this.target) return 0;
    if (this.outbox) return this.outbox.count ? this.outbox.count() : this.outbox.pending(this.batchSize).length;
    return this.buffer.length;
  }

  /**
   * Shutdown step one: stop the timer and keep sending, with the normal backoff, until nothing is
   * pending or `timeoutMs` is spent. Awaitable and bounded, so a service can give the audit trail a
   * budget (`AUDIT_DRAIN_MS`) that fits inside its `forceExitMs`. Returns what is still pending.
   * @param {{ timeoutMs?: number }} [o]
   * @returns {Promise<{ pending: number, timedOut: boolean }>}
   */
  async drain({ timeoutMs = 10_000 } = {}) {
    this.#stopTimer();
    if (!this.target) return { pending: 0, timedOut: false };
    const deadline = Date.now() + timeoutMs;
    while (this.pendingCount() > 0) {
      const left = deadline - Date.now();
      if (left <= 0) return { pending: this.pendingCount(), timedOut: true };
      if (this.flushing) { await this.sleep(Math.min(50, left)); continue; }
      await this.#flushAll({ deadline });
    }
    return { pending: 0, timedOut: false };
  }

  /**
   * Shutdown step two: stop the timer and make exactly one request per pending batch, with no
   * backoff, so the call ends within a few `timeoutMs` at most. What still fails is lost (buffer mode)
   * or stays in the outbox for the next start. Call `drain()` first when the events matter.
   */
  async close() {
    this.#stopTimer();
    if (!this.target) return;
    // A flush started by the timer may still be running its backoff; it is not awaited (it could sleep
    // for up to a minute) — the events it holds stay in the buffer/outbox and get the one attempt below
    // once it yields, or are left behind.
    if (this.flushing) return;
    await this.#flushAll({ attempts: 1 });
  }

  #stopTimer() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** @param {{ attempts?: number, deadline?: number }} o */
  async #flushAll(o) {
    if (!this.target || this.flushing) return;
    if (this.outbox) return this.#flushOutbox(this.outbox, o);
    if (this.buffer.length === 0) return;
    this.flushing = true;
    try {
      while (this.buffer.length) {
        const events = this.buffer.slice(0, this.batchSize);
        const ok = await this.#send(events, o);
        if (!ok) return;
        this.buffer.splice(0, events.length);
      }
    } finally {
      this.flushing = false;
    }
  }

  /** @param {OutboxSource} outbox @param {{ attempts?: number, deadline?: number }} o */
  async #flushOutbox(outbox, o) {
    this.flushing = true;
    try {
      outbox.purge?.();
      for (;;) {
        const rows = outbox.pending(this.batchSize);
        if (rows.length === 0) return;
        const events = rows.map((r) => ({ id: r.id, at: new Date(r.at).toISOString(), ...JSON.parse(r.payload) }));
        const ok = await this.#send(events, o);
        if (!ok) return;
        outbox.markSent(rows.map((r) => r.id));
      }
    } finally {
      this.flushing = false;
    }
  }

  /**
   * @param {object[]} events
   * @param {{ attempts?: number, deadline?: number }} [o] `attempts` caps the tries (default `MAX_ATTEMPTS`);
   *   `deadline` (epoch ms) stops before a backoff sleep that would overrun it.
   * @returns {Promise<boolean>} true when accepted or dropped for good; false to retry later.
   */
  async #send(events, { attempts = AuditClient.MAX_ATTEMPTS, deadline = Infinity } = {}) {
    const target = /** @type {{ url: string, apiKey: string }} */ (this.target);
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt > 0) {
        const wait = Math.min(30_000, 500 * 2 ** attempt);
        if (Date.now() + wait > deadline) break;
        await this.sleep(wait);
      }
      try {
        const res = await this.fetch(`${target.url}/v1/events/batch`, {
          method: 'POST',
          headers: { authorization: `Bearer ${target.apiKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({ events }),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (res.ok) { this.stats.sent += events.length; return true; }
        // A redirect is a misconfigured target (fetch follows the safe ones itself); retrying it cannot help.
        if ((res.status >= 300 && res.status < 400) || (res.status >= 400 && res.status < 500 && res.status !== 429)) {
          this.logger.error({ status: res.status, body: (await res.text()).slice(0, 300), events: events.length }, 'audit batch rejected, dropping');
          this.stats.dropped += events.length;
          return true;
        }
      } catch (err) {
        if (attempt === attempts - 1) this.logger.warn({ err: err instanceof Error ? err.message : String(err), events: events.length }, 'audit service unreachable, keeping events for the next flush');
      }
    }
    this.stats.failed++;
    return false;
  }

  /**
   * Fastify `onSend` hook: routes with `config.audit` record one event per completed request,
   * `success` below 400, `denied` on 403; other errors are not audit events.
   * @param {AuditClient|undefined} client
   */
  static hook(client) {
    /** @type {import('fastify').onSendAsyncHookHandler} */
    return async (request, reply, payload) => {
      const cfg = /** @type {AuditRouteConfig|undefined} */ (/** @type {any} */ (request.routeOptions?.config)?.audit);
      if (!cfg || !client?.enabled) return payload;
      // An Idempotency-Key replay did not run the write again; it was recorded the first time.
      if (reply.getHeader?.('idempotent-replayed') === 'true') return payload;
      const status = reply.statusCode;
      if (status >= 400 && status !== 403) return payload;
      let body = null;
      if (status < 400 && typeof payload === 'string' && payload.startsWith('{')) { try { body = JSON.parse(payload); } catch { body = null; } }
      const r = /** @type {any} */ (request);
      const keyId = r.apiKey?.id ?? r.apiKeyId;
      let target;
      try { target = cfg.target?.(request, body) ?? undefined; } catch { target = undefined; }
      try {
        client.record({
          action: cfg.action,
          outcome: status === 403 ? 'denied' : 'success',
          actor: keyId ? { type: 'apikey', id: String(keyId) } : undefined,
          target,
          ip: request.ip,
          userAgent: typeof request.headers['user-agent'] === 'string' ? request.headers['user-agent'].slice(0, 512) : undefined,
          requestId: String(request.id),
          meta: status < 400 ? cfg.meta?.(request, body) : undefined,
        });
      } catch (err) {
        request.log.warn({ err, action: cfg.action }, 'audit event not recorded');
      }
      return payload;
    };
  }
}
