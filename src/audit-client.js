import { isIP } from 'node:net';
import { createHash } from 'node:crypto';
import { Ids } from './ids.js';
import { ResponseBody } from './response-body.js';

export { AuditMetrics } from './audit-metrics.js';
export { AuditOutbox } from './audit-outbox.js';

/**
 * @typedef {{ warn: (obj: object, msg?: string) => void, error: (obj: object, msg?: string) => void }} AuditLogger
 * @typedef {{ type: string, id: string, name?: string }} AuditParty
 * @typedef {{ action: string, outcome?: 'success'|'failure'|'denied', actor?: AuditParty, target?: AuditParty, ip?: string, userAgent?: string, requestId?: string, meta?: object }} AuditEvent
 * @typedef {{ action: string, target?: (request: import('fastify').FastifyRequest, body: any) => AuditParty|null|undefined, meta?: (request: import('fastify').FastifyRequest, body: any) => object|undefined }} AuditRouteConfig
 * @typedef {AuditEvent & { id?: string, at?: string }} WireEvent  An event as it is posted.
 * @typedef {{ key: unknown, event: WireEvent, bare?: boolean }} OutgoingEvent  `key`: the buffer entry or outbox row id it came from; `bare`: its meta was already given up.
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
 * @property {(ids: string[]) => void} markSent These ids are settled: delivered, or refused for good on
 *   their own by the audit service (logged and counted as `dropped`). A target that refuses this
 *   service as a whole (401, 403, 404, a redirect) never settles a row. Must be safe to call with
 *   ids already marked (a crash-and-retry can call it, or attempt to, more than once).
 * @property {() => void} [purge] Delete old sent rows per whatever retention window the caller
 *   configured; called once per flush tick. Optional — omit to keep every sent row forever.
 * @property {(e: AuditEvent) => void} [add] Store an event as a row. With it `record()` works in outbox mode too.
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
 *   in-memory buffer. {@link AuditOutbox} is that table's store. `record()` (the route hook uses it)
 *   then writes a row too, in the caller's transaction when one is open.
 *
 * What happens to a batch the target does not accept, in either mode:
 *
 * - **unreachable, 408, 425, 429, 5xx**: retried with backoff, then kept for the next flush.
 * - **400, 413, 422 from the audit service**: some event in the batch is bad. The batch is halved until
 *   the bad one stands alone, so the others are delivered. A lone event gets one more try without
 *   what was refused: its `at` when it is outside the service's accepted range (the time moves to
 *   `meta.occurredAt`), otherwise its `meta`. Refused again, it is dropped with an error line.
 * - **anything else (401, 403, 404, a redirect, a 400 that does not come from the audit service)**: the
 *   target is misconfigured or the key was rotated. Nothing is lost: the events stay, the timer
 *   backs off from 5 s to 5 min, each attempt logs an error and {@link refusal} (metric
 *   `audit_forward_refused_status`) stays set until a batch is accepted.
 *
 * The in-memory buffer is bounded: past `MAX_BUFFER` the oldest event is dropped, counted and logged.
 * Over-long fields are cut to what the audit service accepts ({@link clamp}). With no target
 * configured every call is a no-op.
 *
 * Shutdown: `drain({ timeoutMs })` keeps retrying with backoff until nothing is pending or the budget
 * is spent, then `close()` stops the timer and makes exactly one request per batch still pending, no
 * backoff, so it finishes inside any PM2 `kill_timeout`. The service's `forceExitMs` must leave room
 * for the drain budget; see the core README, "Shutdown order".
 */
export class AuditClient {
  static MAX_BUFFER = 5_000;
  static MAX_ATTEMPTS = 6;
  /** Pause of the periodic flush after the target refused this service: doubles from the first to the second value. */
  static REFUSED_BACKOFF_MS = 5_000;
  static REFUSED_BACKOFF_CAP_MS = 300_000;
  /** Between two passes of a drain that has less time left than the normal backoff. */
  static DRAIN_PAUSE_MS = 500;
  /** Field lengths atc-audit accepts (its `src/http/schemas.js`). */
  static LIMITS = Object.freeze({ action: 120, kind: 32, id: 128, name: 200, ip: 45, userAgent: 512, requestId: 128 });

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
    /** Set while the target refuses this service as a whole; null once a batch is accepted. @type {{ status: number, since: number, attempts: number, retryAt: number }|null} */
    this.refusal = null;
    /** Events pushed out of the full buffer since the last log line about it. */
    this.overflow = 0;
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
   * Queue one event. Returns false when forwarding is disabled. In outbox mode the event becomes a row
   * of the outbox; a source without `add` throws, rather than silently accepting an event that would
   * not be durable. The event is
   * clamped ({@link clamp}) and copied here, so a malformed one never enters the buffer: one that
   * cannot even be read is dropped with an error line, and `false` is returned.
   * @param {AuditEvent} e
   */
  record(e) {
    if (this.outbox && !this.outbox.add) throw new Error('AuditClient.record() is not used in outbox mode — insert into the outbox table directly, in the same transaction as the business mutation');
    if (!this.target) return false;
    if (this.outbox?.add) {
      this.outbox.add(e);
      this.stats.recorded++;
      return true;
    }
    /** @type {WireEvent & { id: string, at: string }} */
    let event;
    try {
      event = { id: Ids.create('aud'), at: new Date().toISOString(), .../** @type {AuditEvent} */ (AuditClient.clamp(e)) };
    } catch (err) {
      this.#drop('', undefined, { err: err instanceof Error ? err.message : 'unreadable' });
      return false;
    }
    if (this.buffer.length >= AuditClient.MAX_BUFFER) {
      this.buffer.shift();
      this.stats.dropped++;
      // One line for the first and then every thousandth: a full buffer under load must not flood the log.
      if (this.overflow++ % 1_000 === 0) this.logger.warn({ buffered: this.buffer.length, droppedSoFar: this.overflow, refusedStatus: this.refusal?.status }, 'audit buffer full, dropping oldest events');
    }
    this.buffer.push(event);
    this.stats.recorded++;
    return true;
  }

  /** Periodic flushing; the timer never keeps the process alive. */
  start() {
    if (!this.target || this.timer) return;
    this.timer = setInterval(() => {
      if (this.refusal && Date.now() < this.refusal.retryAt) return;
      this.flush().catch((err) => { this.logger.error({ err: err instanceof Error ? err.message : String(err) }, 'audit flush failed'); });
    }, this.flushMs);
    this.timer.unref();
  }

  /**
   * Send everything pending, batch by batch — from the outbox table in outbox mode, from the
   * in-memory buffer otherwise. A batch that keeps failing stays for the next flush, in either mode.
   * A concurrent flush (the timer firing while one runs) returns at once. Only the timer waits out the
   * pause after a refusal; calling this tries now.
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
   * budget (`AUDIT_DRAIN_MS`) that fits inside its `forceExitMs`. Returns what is still pending. A
   * target that refuses this service ends the drain at once (`timedOut: false`, `pending` > 0): waiting
   * cannot fix a wrong key or URL.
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
      if (this.refusal) return { pending: this.pendingCount(), timedOut: false };
      // Still pending: the next backoff would overrun the deadline. The time left is for a few spaced tries, not for a loop.
      const rest = deadline - Date.now();
      if (rest > 0 && this.pendingCount() > 0) await this.sleep(Math.min(AuditClient.DRAIN_PAUSE_MS, rest));
    }
    return { pending: 0, timedOut: false };
  }

  /**
   * Shutdown step two: stop the timer and make exactly one request per pending batch (more only
   * to isolate a bad event), with no backoff, so the call ends within a few `timeoutMs` at most. What still fails is lost (buffer mode)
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
    this.flushing = true;
    try {
      if (this.outbox) await this.#flushOutbox(this.outbox, o);
      else await this.#flushBuffer(o);
    } finally {
      this.flushing = false;
    }
  }

  /** @param {{ attempts?: number, deadline?: number }} o */
  async #flushBuffer(o) {
    const pass = { ...o, maxAgeMs: Infinity };
    while (this.buffer.length && Date.now() < (o.deadline ?? Infinity)) {
      /** @type {OutgoingEvent[]} */
      const batch = [];
      for (const e of this.buffer.slice(0, this.batchSize)) {
        try {
          batch.push({ key: e, event: AuditClient.clamp(e) });
        } catch (err) {
          this.#drop('', undefined, { err: err instanceof Error ? err.message : 'unreadable' });
          this.#forget(new Set([e]));
        }
      }
      // By identity, not by position: a full buffer may have shifted its head out while the batch was on the wire.
      if (batch.length && !(await this.#deliver(batch, pass, (done) => this.#forget(new Set(done))))) return;
    }
  }

  /** Remove settled events from the buffer, keeping its order. @param {Set<unknown>} done */
  #forget(done) {
    let kept = 0;
    for (const e of this.buffer) if (!done.has(e)) this.buffer[kept++] = e;
    this.buffer.length = kept;
  }

  /** @param {OutboxSource} outbox @param {{ attempts?: number, deadline?: number }} o */
  async #flushOutbox(outbox, o) {
    const pass = { ...o, maxAgeMs: Infinity };
    outbox.purge?.();
    while (Date.now() < (o.deadline ?? Infinity)) {
      const rows = outbox.pending(this.batchSize);
      if (rows.length === 0) return;
      /** @type {OutgoingEvent[]} */
      const batch = [];
      for (const r of rows) {
        try {
          batch.push({ key: r.id, event: AuditClient.clamp({ ...JSON.parse(r.payload), id: r.id, at: new Date(r.at).toISOString() }) });
        } catch (err) {
          this.#drop(r.id, undefined, { err: err instanceof Error ? err.message : String(err) });
          outbox.markSent([r.id]);
        }
      }
      if (batch.length && !(await this.#deliver(batch, pass, (done) => outbox.markSent(/** @type {string[]} */ (done))))) return;
    }
  }

  /**
   * Send a batch; halve it when the audit service refuses its content, so one bad event costs only
   * itself. `settle` is called for every part as soon as it is delivered or dropped, so a part that
   * went through is never sent again when a later one has to wait.
   * @param {OutgoingEvent[]} batch
   * @param {{ attempts?: number, deadline?: number, maxAgeMs: number }} pass  `maxAgeMs`: the age the
   *   service was seen to refuse in this flush; older events go out without their `at` straight away.
   * @param {(keys: unknown[]) => void} settle
   * @returns {Promise<boolean>} false: stop here, what is left waits for the next flush.
   */
  async #deliver(batch, pass, settle) {
    const now = Date.now();
    for (const o of batch) if (o.event.at !== undefined && now - Date.parse(o.event.at) >= pass.maxAgeMs) o.event = AuditClient.#undated(o.event);
    const answer = await this.#send(batch.map((o) => o.event), pass);
    if (answer === 'later') return false;
    if (answer === 'sent') {
      this.stats.sent += batch.length;
      settle(batch.map((o) => o.key));
      return true;
    }
    if (batch.length > 1) {
      const half = Math.ceil(batch.length / 2);
      const parts = [batch.slice(0, half), batch.slice(half)];
      // Newer half first when the times are refused: that finds the accepted age in a few steps, and
      // `maxAgeMs` then covers every older event without asking again.
      if (answer.code === 'TIMESTAMP_INVALID') parts.reverse();
      for (const part of parts) {
        if (Date.now() >= (pass.deadline ?? Infinity) || !(await this.#deliver(part, pass, settle))) return false;
      }
      return true;
    }
    const [one] = batch;
    if (answer.code === 'TIMESTAMP_INVALID' && one.event.at !== undefined) {
      pass.maxAgeMs = Math.min(pass.maxAgeMs, Math.max(0, now - Date.parse(one.event.at)));
      one.event = AuditClient.#undated(one.event);
      return this.#deliver(batch, pass, settle);
    }
    if (one.event.meta !== undefined && !one.bare) {
      this.logger.warn({ id: one.event.id, action: one.event.action, status: answer.status, code: answer.code }, 'audit event refused, sending it without its meta');
      one.bare = true;
      const { occurredAt } = /** @type {{ occurredAt?: string }} */ (one.event.meta);
      one.event = { ...one.event, meta: { metaRefused: answer.code || String(answer.status), ...(occurredAt === undefined ? {} : { occurredAt }) } };
      return this.#deliver(batch, pass, settle);
    }
    this.#drop(String(one.event.id), one.event.action, { status: answer.status, body: answer.body });
    settle([one.key]);
    return true;
  }

  /** @param {string} id @param {string|undefined} action @param {object} why */
  #drop(id, action, why) {
    this.stats.dropped++;
    this.logger.error({ id, action, ...why }, 'audit event rejected, dropping it');
  }

  /** The event without its `at` (the audit service then stamps it on arrival); the time it happened moves to `meta.occurredAt`. @param {WireEvent} e @returns {WireEvent} */
  static #undated({ at, ...e }) {
    return { ...e, meta: { ...e.meta, occurredAt: at } };
  }

  /**
   * The event as the audit service accepts it: known fields only, over-long ones cut, empty ones left
   * out, an `ip` that is not an address left out. An actor or target id over the limit keeps its
   * start plus a hash of the whole, so two long ids never become the same one. Whatever a field
   * holds, the result has a JSON form: a value without a string form (an object, a symbol) is left
   * out, and a `meta` that cannot be serialized (cyclic, a throwing `toJSON`) becomes
   * `{ metaRefused: 'NOT_SERIALIZABLE' }`. Only an event whose own properties cannot be read throws.
   * @param {AuditEvent & { id?: string, at?: string }} e
   * @returns {WireEvent}
   */
  static clamp(e) {
    const L = AuditClient.LIMITS;
    const ip = AuditClient.#cut(e.ip, L.ip + 1);
    /** @type {Record<string, unknown>} */
    const out = {
      id: AuditClient.#text(e.id), at: AuditClient.#text(e.at), action: AuditClient.#cut(e.action, L.action) ?? '', outcome: AuditClient.#text(e.outcome),
      actor: AuditClient.#party(e.actor), target: AuditClient.#party(e.target), ip: ip && ip.length <= L.ip && isIP(ip) ? ip : undefined,
      userAgent: AuditClient.#cut(e.userAgent, L.userAgent), requestId: AuditClient.#cut(e.requestId, L.requestId), meta: AuditClient.#meta(e.meta),
    };
    for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
    return /** @type {any} */ (out);
  }

  /**
   * The text of a string, number, boolean or bigint; undefined for anything else and for ''. A NUL and
   * half a surrogate pair become U+FFFD: SQLite does not give them back as they were written, so the
   * audit service refuses them (they would break its hash chain).
   * @param {unknown} v @returns {string|undefined}
   */
  static #text(v) {
    if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean' && typeof v !== 'bigint') return undefined;
    return String(v).replace(/[\0\p{Surrogate}]/gu, '\uFFFD') || undefined; // with `u` a whole pair is one character and does not match
  }

  /** At most `max` characters of a value's text, never ending in half a surrogate pair. @param {unknown} v @param {number} max */
  static #cut(v, max) {
    const text = AuditClient.#text(v);
    return text === undefined || text.length <= max ? text : text.slice(0, max).replace(/[\uD800-\uDBFF]$/, '');
  }

  /** @param {AuditParty|null|undefined} p @returns {AuditParty|undefined} */
  static #party(p) {
    const id = AuditClient.#clampId(p?.id);
    if (!p || id === undefined) return undefined;
    const name = AuditClient.#cut(p.name, AuditClient.LIMITS.name);
    return { type: AuditClient.#cut(p.type, AuditClient.LIMITS.kind) ?? 'unknown', id, ...(name === undefined ? {} : { name }) };
  }

  /** @param {unknown} v */
  static #clampId(v) {
    const id = AuditClient.#text(v);
    const max = AuditClient.LIMITS.id;
    return id === undefined || id.length <= max ? id : `${AuditClient.#cut(id, max - 17)}~${createHash('sha256').update(id).digest('hex').slice(0, 16)}`;
  }

  /** A plain JSON copy (a bigint as its digits), so nothing that happens to the caller's object later can break a batch. @param {unknown} meta @returns {Record<string, unknown>|undefined} */
  static #meta(meta) {
    if (meta === undefined || meta === null) return undefined;
    try {
      return JSON.parse(JSON.stringify(meta, (_k, v) => (typeof v === 'bigint' ? String(v) : v)));
    } catch {
      return { metaRefused: 'NOT_SERIALIZABLE' };
    }
  }

  /**
   * One request with its retries.
   * @param {WireEvent[]} events
   * @param {{ attempts?: number, deadline?: number }} [o] `attempts` caps the tries (default `MAX_ATTEMPTS`);
   *   `deadline` (epoch ms) stops before a backoff sleep that would overrun it.
   * @returns {Promise<'sent'|'later'|{ status: number, code: string, body: string }>} `later`: keep the
   *   events (unreachable, or the target refuses this service); an object: the audit service refuses the content.
   */
  async #send(events, { attempts = AuditClient.MAX_ATTEMPTS, deadline = Infinity } = {}) {
    const target = /** @type {{ url: string, apiKey: string }} */ (this.target);
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt > 0) {
        const wait = Math.min(30_000, 500 * 2 ** attempt);
        if (Date.now() + wait > deadline) break;
        await this.sleep(wait);
      }
      /** @type {string} */
      let failure;
      try {
        const res = await this.fetch(`${target.url}/v1/events/batch`, {
          method: 'POST',
          headers: { authorization: `Bearer ${target.apiKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({ events }),
          // Never followed: a 301/302 turns the POST into a GET, whose 200 would count as delivered.
          redirect: 'manual',
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        const { status } = res;
        if (res.ok) {
          if (this.refusal) this.logger.warn({ status: this.refusal.status, refusedForMs: Date.now() - this.refusal.since }, 'audit target accepts events again');
          this.refusal = null;
          this.overflow = 0;
          await ResponseBody.discard(res);
          return 'sent';
        }
        const body = await ResponseBody.snippet(res);
        if (status >= 500 || status === 408 || status === 425 || status === 429) {
          failure = `audit service responded ${status}`;
        } else {
          const code = AuditClient.#errorCode(body);
          // A proxy in front answers 413 in its own words; a 400 without the platform's error envelope is not the audit service talking.
          if (status === 413 || ((status === 400 || status === 422) && code)) return { status, code, body: body.slice(0, 300) };
          this.#refused(status, body, events.length);
          return 'later';
        }
      } catch (err) {
        failure = err instanceof Error ? err.message : String(err);
      }
      if (attempt === attempts - 1) this.logger.warn({ err: failure, events: events.length }, 'audit service unreachable, keeping events for the next flush');
    }
    this.stats.failed++;
    return 'later';
  }

  /** The platform's `{ error: { code } }`, or '' when the body is something else. @param {string} body */
  static #errorCode(body) {
    try {
      const code = JSON.parse(body)?.error?.code;
      return typeof code === 'string' ? code : '';
    } catch {
      return '';
    }
  }

  /** The target refuses this service, not an event: keep everything and pause the timer. @param {number} status @param {string} body @param {number} events */
  #refused(status, body, events) {
    const attempts = (this.refusal?.attempts ?? 0) + 1;
    const wait = Math.min(AuditClient.REFUSED_BACKOFF_CAP_MS, AuditClient.REFUSED_BACKOFF_MS * 2 ** (attempts - 1));
    this.refusal = { status, since: this.refusal?.since ?? Date.now(), attempts, retryAt: Date.now() + wait };
    this.stats.failed++;
    this.logger.error({ status, body: body.slice(0, 300), events, attempts, retryInMs: wait }, 'audit target refuses this service (check AUDIT_URL and AUDIT_API_KEY), keeping events');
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
          userAgent: typeof request.headers['user-agent'] === 'string' ? request.headers['user-agent'] : undefined,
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
