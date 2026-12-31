import { randomUUID } from 'node:crypto';
import { Cursor, Page } from './pagination.js';

/** @typedef {import('./db.js').Database} Database */
/** @typedef {import('./webhook-out-client.js').WebhookOutClient} WebhookOutClient */
/** @typedef {{ info?: Function, warn: (o: object, m: string) => void, error: (o: object, m: string) => void }} OutboxLogger */
/**
 * @typedef {object} OutboxRow
 * @property {number} seq
 * @property {string} event_id    Random; names the event at atc-webhook-out.
 * @property {string} type
 * @property {string} data        JSON text of the event body.
 * @property {number} created_at
 * @property {number} next_at     Not tried before this time.
 * @property {number} attempts
 * @property {number|null} sent_at
 * @property {string|null} last_error
 * @property {number|null} dead_at  Set when the attempts were used up.
 * @property {string|null} [subject]  Only in a table ordered by subject.
 */

/**
 * Durable events for atc-webhook-out. The service writes a row in the transaction of the change it
 * reports, so a crash between the two can neither lose nor invent an event. {@link start} delivers the
 * rows later, oldest first, at least once: the idempotency key is `<source>:<event_id>`, the same on
 * every attempt. The id is random and not the `seq`: after a restore of this database alone the
 * sequence continues at a value it had before, and a new event would pass for one already delivered.
 *
 * The table is the service's own, created by its migrations:
 *
 * ```sql
 * CREATE TABLE outbox (
 *   seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL,
 *   created_at INTEGER NOT NULL, next_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
 *   sent_at INTEGER, last_error TEXT, dead_at INTEGER  -- and `subject TEXT` with `bySubject`
 * );
 * ```
 *
 * A pass stops at its first failure, so an unreachable target costs one attempt per pass, not one per
 * event. The failed event waits `1 s × 2^attempts` (at most 10 minutes) while later ones go out: it is
 * delayed but blocks nothing. With `bySubject` the later events of the same subject wait behind it,
 * so the events of one subject arrive in order. After `maxAttempts` an event is dead: it is not tried again,
 * stays listed ({@link listDead}) until {@link prune}, and can be requeued ({@link requeueDead}).
 *
 * One process delivers: two that share the table would send an event twice (with the same key).
 */
export class Outbox {
  static MAX_ATTEMPTS = 20;
  static BACKOFF_CAP_MS = 600_000;
  /** Events of one pass. */
  static BATCH = 50;

  /** @type {NodeJS.Timeout|null} */ #timer = null;
  /** @type {Promise<unknown>|null} */ #pass = null;
  #stopping = false;

  /**
   * @param {Database} db
   * @param {object} o
   * @param {string} o.source  Service id used in the idempotency key.
   * @param {boolean} [o.enabled]  False when nothing delivers the events (no `WEBHOOK_OUT_URL`): then none are written.
   * @param {number} [o.maxAttempts]
   * @param {boolean} [o.bySubject]  Keep the events of one `subject` in order; needs the `subject` column.
   * @param {() => number} [o.now]
   * @param {OutboxLogger} [o.logger]  May be set later.
   * @param {(e: { seq: number, type: string, attempts: number, error: string }) => void} [o.onDead]  Called once per event that gave up.
   */
  constructor(db, { source, enabled = true, maxAttempts = Outbox.MAX_ATTEMPTS, bySubject = false, now = Date.now, logger, onDead }) {
    this.db = db;
    this.source = source;
    this.enabled = enabled;
    this.maxAttempts = maxAttempts;
    this.bySubject = bySubject;
    this.now = now;
    this.logger = logger;
    this.onDead = onDead;
    const inOrder = bySubject
      ? 'AND (subject IS NULL OR NOT EXISTS (SELECT 1 FROM outbox AS e WHERE e.subject = o.subject AND e.seq < o.seq AND e.sent_at IS NULL AND e.dead_at IS NULL AND e.next_at > :now))'
      : '';
    this.stmt = {
      insert: db.prepare(bySubject ? 'INSERT INTO outbox (event_id, type, data, created_at, next_at, subject) VALUES (?, ?, ?, ?, ?, ?)' : 'INSERT INTO outbox (event_id, type, data, created_at, next_at) VALUES (?, ?, ?, ?, ?)'),
      due: db.prepare(`SELECT * FROM outbox AS o WHERE sent_at IS NULL AND dead_at IS NULL AND next_at <= :now ${inOrder} ORDER BY seq LIMIT :limit`),
      sent: db.prepare('UPDATE outbox SET sent_at = ?, attempts = attempts + 1, last_error = NULL WHERE seq = ?'),
      failed: db.prepare('UPDATE outbox SET attempts = attempts + 1, next_at = ?, last_error = ?, dead_at = ? WHERE seq = ?'),
      stats: db.prepare('SELECT COUNT(*) FILTER (WHERE sent_at IS NULL AND dead_at IS NULL) AS pending, COUNT(*) FILTER (WHERE dead_at IS NOT NULL) AS dead FROM outbox'),
      prune: db.prepare('DELETE FROM outbox WHERE sent_at < ? OR dead_at < ?'),
      pruneAll: db.prepare('DELETE FROM outbox WHERE created_at < ?'),
      dead: db.prepare('SELECT * FROM outbox WHERE dead_at IS NOT NULL AND seq < ? ORDER BY seq DESC LIMIT ?'),
      requeue: db.prepare('UPDATE outbox SET dead_at = NULL, attempts = 0, next_at = ? WHERE dead_at IS NOT NULL AND seq = ?'),
      requeueAll: db.prepare('UPDATE outbox SET dead_at = NULL, attempts = 0, next_at = ? WHERE dead_at IS NOT NULL'),
    };
  }

  /**
   * Write an event; call it in the transaction of the change the event reports.
   * @param {string} type @param {object} data @param {{ now?: number, subject?: string|null }} [o]
   */
  add(type, data, { now = this.now(), subject = null } = {}) {
    if (!this.enabled) return;
    this.stmt.insert.run(randomUUID(), type, JSON.stringify(data), now, now, ...(this.bySubject ? [subject] : []));
  }

  /** Events to deliver now, oldest first. @param {number} [now] @param {number} [limit] @returns {OutboxRow[]} */
  due(now = this.now(), limit = Outbox.BATCH) {
    return /** @type {any} */ (this.stmt.due.all({ now, limit }));
  }

  /** @returns {{ pending: number, dead: number }} */
  stats() {
    const r = /** @type {{ pending: number, dead: number }} */ (this.stmt.stats.get());
    return { pending: Number(r.pending), dead: Number(r.dead) };
  }

  /**
   * Drop the events delivered or given up on before `before`; with delivery switched off also the
   * undelivered ones of that age, because nothing will ever send them.
   * @param {number} before
   */
  prune(before) {
    return Number((this.enabled ? this.stmt.prune.run(before, before) : this.stmt.pruneAll.run(before)).changes);
  }

  /** Dead events, newest first; an unreadable cursor is a `CursorError` (400). @param {{ limit: number, cursor?: string }} q @returns {{ items: OutboxRow[], nextCursor: string|null }} */
  listDead({ limit, cursor }) {
    const before = cursor ? Cursor.decode(cursor, Outbox.#isCursor).seq : Number.MAX_SAFE_INTEGER;
    const rows = /** @type {OutboxRow[]} */ (/** @type {unknown} */ (this.stmt.dead.all(before, limit + 1)));
    return Page.of(rows, limit, (last) => ({ seq: last.seq }));
  }

  /**
   * Give dead events a full new set of attempts: the named ones (a `seq` that is not dead is skipped)
   * or all of them. The idempotency key stays the same. Returns how many.
   * @param {{ seqs?: number[], all?: boolean }} which
   */
  requeueDead({ seqs = [], all = false }) {
    const now = this.now();
    if (all) return Number(this.stmt.requeueAll.run(now).changes);
    return this.db.transaction(() => seqs.reduce((n, seq) => n + Number(this.stmt.requeue.run(now, seq).changes), 0));
  }

  /**
   * One pass over the due events. Returns how many were sent.
   * @param {Pick<WebhookOutClient, 'send'>} client
   */
  async publishDue(client) {
    let sent = 0;
    for (const e of this.due()) {
      if (this.#stopping) break;
      try {
        await client.send({ key: `${this.source}:${e.event_id}`, type: e.type, data: JSON.parse(e.data) });
      } catch (err) {
        this.#failed(e, err instanceof Error ? err.message : String(err));
        break;
      }
      // Outside the try: when the row cannot be written the event was still delivered, and it is no failed
      // attempt. It stays due and goes out again with the same key.
      this.stmt.sent.run(this.now(), e.seq);
      sent += 1;
    }
    return sent;
  }

  /** Deliver due events now and then every `intervalMs`, one pass at a time. @param {Pick<WebhookOutClient, 'send'>} client @param {{ intervalMs: number }} o */
  start(client, { intervalMs }) {
    if (this.#timer) return;
    this.#stopping = false;
    const pass = () => {
      this.#pass ??= this.publishDue(client)
        .catch((err) => this.logger?.error({ err }, 'outbox delivery failed'))
        .finally(() => { this.#pass = null; });
    };
    this.#timer = setInterval(pass, intervalMs);
    this.#timer.unref();
    pass();
  }

  /** Stop delivering. Waits for the one event on its way, so at most the client's timeout; the rest stays for the next start. */
  async stop() {
    this.#stopping = true;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    await this.#pass;
  }

  /** @param {OutboxRow} e @param {string} error */
  #failed(e, error) {
    const now = this.now();
    const attempts = e.attempts + 1;
    const dead = attempts >= this.maxAttempts;
    this.stmt.failed.run(now + Math.min(Outbox.BACKOFF_CAP_MS, 1_000 * 2 ** e.attempts), error.slice(0, 500), dead ? now : null, e.seq);
    this.logger?.[dead ? 'error' : 'warn']({ seq: e.seq, type: e.type, attempts, error }, dead ? 'outbox event gave up after the last attempt' : 'outbox event delivery failed; will retry');
    if (dead) this.onDead?.({ seq: e.seq, type: e.type, attempts, error });
  }

  /** @param {any} p @returns {p is { seq: number }} */
  static #isCursor(p) { return Number.isSafeInteger(p.seq); }
}
