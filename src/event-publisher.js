import { randomUUID } from 'node:crypto';
import { WebhookOutClient } from './webhook-out-client.js';

export { WebhookOutClient } from './webhook-out-client.js';

/** @typedef {'published'|'sent'|'dropped'|'failed'} EventOutcome */
/**
 * @typedef {object} EventCounters  Persistent counts, named `events_publish_<outcome>`.
 * @property {(name: string) => void} add
 * @property {(name: string) => number} get
 */

/**
 * Best-effort publisher of operational and domain events to atc-webhook-out (`POST /v1/events`).
 * `publish` never throws and never waits: events go into a bounded in-memory queue and one drain
 * loop sends them with a few retries. Every event carries the idempotency key `<source>:<uuid>`, so
 * a retry after a lost response never fans out twice. A full queue drops the oldest event; a
 * restart loses what is still queued, which is acceptable for alerts (the next failure raises them
 * again). Where an event must survive a crash the service keeps an `Outbox` instead.
 * Without a target the publisher is disabled and `publish` returns false.
 *
 * Shutdown: `close()` sends what is queued without further backoff, for at most its timeout. What is
 * left then is counted as dropped and logged.
 */
export class EventPublisher {
  static CAPACITY = 500;
  static RETRIES = 3;

  /** @type {Record<EventOutcome, number>} */ #inMemory = { published: 0, sent: 0, dropped: 0, failed: 0 };
  /** Whether an event is on its way; it has left the queue, so a full queue drops one that still waits. */ #sending = false;
  /** Ends the backoff in progress, if any. @type {() => void} */ #wake = () => {};

  /**
   * @param {object} o
   * @param {string} o.source  Service id used in the idempotency key.
   * @param {import('./webhook-out-client.js').WebhookOutTarget|null} o.target
   * @param {typeof fetch} [o.fetchImpl]
   * @param {number} [o.backoffMs]  First retry delay; doubles per attempt.
   * @param {number} [o.capacity]
   * @param {EventCounters} [o.counters]  Keeps `events_publish_total` across restarts; without it the counts are of this process.
   */
  constructor({ source, target, fetchImpl = fetch, backoffMs = 500, capacity = EventPublisher.CAPACITY, counters }) {
    this.source = source;
    this.client = target ? new WebhookOutClient(target, fetchImpl) : null;
    this.backoffMs = backoffMs;
    this.capacity = capacity;
    this.counters = counters ?? null;
    /** @type {{ type: string, data: unknown, key: string }[]} */
    this.queue = [];
    /** @type {{ warn: Function }|undefined} */
    this.logger = undefined;
    this.closing = false;
    /** @type {Promise<void>|null} */
    this.draining = null;
    this.abort = new AbortController();
  }

  get enabled() { return this.client !== null; }

  /** Events not settled yet, the one being sent included. */
  get pending() { return this.queue.length + (this.#sending ? 1 : 0); }

  /** Totals since the database was created with persistent counters, since the start of the process without. @returns {Record<EventOutcome, number>} */
  get stats() {
    const c = this.counters;
    if (!c) return { ...this.#inMemory };
    return { published: c.get('events_publish_published'), sent: c.get('events_publish_sent'), dropped: c.get('events_publish_dropped'), failed: c.get('events_publish_failed') };
  }

  /** Queue an event. @param {string} type @param {unknown} [data] @returns {boolean} false when disabled or closed. */
  publish(type, data = null) {
    if (!this.client || this.closing) return false;
    this.#count('published');
    if (this.queue.length >= this.capacity) { this.queue.shift(); this.#count('dropped'); }
    this.queue.push({ type, data, key: `${this.source}:${randomUUID()}` });
    this.draining ??= this.#drain(this.client);
    return true;
  }

  /** Stops accepting events and waits, at most `timeoutMs`, for the queue to empty. @param {number} [timeoutMs] */
  async close(timeoutMs = 5_000) {
    this.closing = true;
    this.#wake();
    const timer = setTimeout(() => this.abort.abort(), timeoutMs);
    await this.draining;
    clearTimeout(timer);
    const lost = this.queue.splice(0).length;
    for (let i = 0; i < lost; i++) this.#count('dropped');
    if (lost) this.logger?.warn({ events: lost }, 'events not published before the shutdown');
  }

  /** Prometheus lines. @returns {string[]} */
  metricLines() {
    const s = this.stats;
    return [
      '# HELP events_publish_enabled 1 when WEBHOOK_OUT_URL is configured and events are published.',
      '# TYPE events_publish_enabled gauge',
      `events_publish_enabled ${this.enabled ? 1 : 0}`,
      `# HELP events_publish_total Events by outcome${this.counters ? ' since the database was created' : ''} (dropped = lost for good, failed = gave up after retries).`,
      '# TYPE events_publish_total counter',
      `events_publish_total{result="published"} ${s.published}`,
      `events_publish_total{result="sent"} ${s.sent}`,
      `events_publish_total{result="dropped"} ${s.dropped}`,
      `events_publish_total{result="failed"} ${s.failed}`,
      '# HELP events_publish_pending Events waiting to be sent.',
      '# TYPE events_publish_pending gauge',
      `events_publish_pending ${this.pending}`,
    ];
  }

  /** A count that cannot be stored (a locked database) costs the count, never the event or its caller. @param {EventOutcome} outcome */
  #count(outcome) {
    if (!this.counters) { this.#inMemory[outcome] += 1; return; }
    try {
      this.counters.add(`events_publish_${outcome}`);
    } catch (err) {
      this.logger?.warn({ err, outcome }, 'event count not stored');
    }
  }

  /** @param {WebhookOutClient} client */
  async #drain(client) {
    while (this.queue.length > 0 && !this.abort.signal.aborted) {
      const e = /** @type {{ type: string, data: unknown, key: string }} */ (this.queue.shift());
      this.#sending = true;
      const sent = await this.#deliver(client, e);
      this.#sending = false;
      this.#count(sent ? 'sent' : 'failed');
    }
    // Cleared here, not in a later microtask: an event published in between would start no new loop.
    this.draining = null;
  }

  /** One event with its retries. @param {WebhookOutClient} client @param {{ type: string, data: unknown, key: string }} e */
  async #deliver(client, e) {
    let delay = this.backoffMs;
    for (let attempt = 0; ; attempt += 1) {
      try {
        await client.send(e, { signal: this.abort.signal });
        return true;
      } catch (err) {
        if (attempt === EventPublisher.RETRIES || this.abort.signal.aborted) {
          this.logger?.warn({ err, type: e.type }, 'event not published');
          return false;
        }
      }
      if (!this.closing) await this.#pause(delay);
      delay *= 2;
    }
  }

  /** The backoff between two attempts; `close()` ends it early. @param {number} ms */
  #pause(ms) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(undefined), ms);
      timer.unref();
      this.#wake = () => { clearTimeout(timer); resolve(undefined); };
    });
  }
}
