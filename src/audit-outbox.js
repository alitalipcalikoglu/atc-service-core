import { AuditClient } from './audit-client.js';
import { Ids } from './ids.js';

/** @typedef {import('./db.js').Database} Database */
/** @typedef {import('./audit-client.js').AuditEvent} AuditEvent */
/** @typedef {import('./audit-client.js').OutboxSource} OutboxSource */

/**
 * The table behind an {@link AuditClient} in outbox mode. {@link add} writes an event as a row, in the
 * caller's transaction when one is open, so the event exists exactly when the change it describes was
 * committed; the client drains the table. An undelivered row is never deleted here.
 *
 * The table is the service's own, created by its migrations:
 * `(id TEXT PRIMARY KEY, at INTEGER NOT NULL, payload TEXT NOT NULL, sent_at INTEGER)`.
 *
 * @implements {OutboxSource}
 */
export class AuditOutbox {
  /**
   * @param {Database} db
   * @param {object} o
   * @param {string} o.table
   * @param {number} o.retentionMs  How long delivered rows are kept.
   * @param {() => number} [o.now]
   */
  constructor(db, { table, retentionMs, now = Date.now }) {
    if (!/^[a-z_]+$/.test(table)) throw new Error(`AuditOutbox: invalid table name ${table}`);
    this.db = db;
    this.retentionMs = retentionMs;
    this.now = now;
    this.stmt = {
      insert: db.prepare(`INSERT INTO ${table} (id, at, payload) VALUES (?, ?, ?)`),
      pending: db.prepare(`SELECT id, at, payload FROM ${table} WHERE sent_at IS NULL ORDER BY at LIMIT ?`),
      count: db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE sent_at IS NULL`),
      sent: db.prepare(`UPDATE ${table} SET sent_at = ? WHERE id = ?`),
      purge: db.prepare(`DELETE FROM ${table} WHERE sent_at IS NOT NULL AND sent_at < ?`),
    };
  }

  /**
   * Store an event, cut to what the audit service accepts ({@link AuditClient.clamp}), so the row always
   * serializes. Its id is the event's id at the audit service, where a repeated delivery is dropped.
   * @param {AuditEvent} event @param {number} [at]
   */
  add(event, at = this.now()) {
    const { id: _id, at: _at, ...payload } = AuditClient.clamp(event);
    this.stmt.insert.run(Ids.create('aud', at), at, JSON.stringify(payload));
  }

  /** Rows not yet delivered, oldest first. @param {number} limit @returns {{ id: string, at: number, payload: string }[]} */
  pending(limit) { return /** @type {any} */ (this.stmt.pending.all(limit)); }

  /** Rows not yet delivered. */
  count() { return Number(/** @type {{ n: number }} */ (this.stmt.count.get()).n); }

  /** @param {string[]} ids */
  markSent(ids) {
    const now = this.now();
    this.db.transaction(() => { for (const id of ids) this.stmt.sent.run(now, id); });
  }

  /** Delete the rows delivered longer than the retention ago. Returns how many. */
  purge() { return this.purgeBefore(this.now() - this.retentionMs); }

  /** @param {number} before */
  purgeBefore(before) { return Number(this.stmt.purge.run(before).changes); }
}
