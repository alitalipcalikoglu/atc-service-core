/**
 * Keyset paging the same way in every service: lists answer `{ items, nextCursor }`, the caller
 * passes `nextCursor` back as `cursor`, and a cursor is an opaque base64url string the service
 * alone can read. A cursor that does not decode, or does not pass the service's own check, is
 * `400 INVALID_CURSOR` (`CursorError`), the one code every service documents for it. The error
 * carries `statusCode` and `code`, so a service lets it propagate and `createErrorHandler` answers
 * `400 INVALID_CURSOR` without any per-service wrapping.
 */
export class CursorError extends Error {
  /** @param {string} [message] */
  constructor(message = 'cursor is not valid') {
    super(message);
    this.name = 'CursorError';
    /** @readonly */
    this.code = 'INVALID_CURSOR';
    /** HTTP status the shared error handler (`createErrorHandler`) answers with. @readonly */
    this.statusCode = 400;
  }
}

export class Cursor {
  /**
   * Default length limit: a cursor longer than this is refused before it is decoded. Large enough
   * for keyset positions built from long natural keys (a 200-character name in any script plus a
   * 200-character id); a list with a tighter or looser bound passes `maxLength` to `decode`.
   */
  static MAX_LENGTH = 2048;

  /**
   * Opaque form of the keyset position (`{ at, id }`, `{ seq }`, ...). JSON, base64url, no padding.
   * @param {Record<string, string|number|boolean|null>} position
   */
  static encode(position) {
    return Buffer.from(JSON.stringify(position), 'utf8').toString('base64url');
  }

  /**
   * The position behind a cursor. `check` is the service's own shape test (`(p) => typeof p.seq === 'number'`);
   * a cursor that fails it, is longer than `maxLength`, or is not valid base64url JSON of an object,
   * throws `CursorError`.
   * @template {Record<string, unknown>} T
   * @param {string} raw
   * @param {(position: Record<string, unknown>) => position is T} [check]
   * @param {{ maxLength?: number }} [opts] `maxLength`: characters accepted, default {@link Cursor.MAX_LENGTH}.
   * @returns {T}
   */
  static decode(raw, check, { maxLength = Cursor.MAX_LENGTH } = {}) {
    if (typeof raw !== 'string' || raw === '' || raw.length > maxLength || !/^[A-Za-z0-9_-]+$/.test(raw)) throw new CursorError();
    /** @type {unknown} */
    let position;
    try { position = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')); } catch { throw new CursorError(); }
    if (!position || typeof position !== 'object' || Array.isArray(position)) throw new CursorError();
    if (check && !check(/** @type {Record<string, unknown>} */ (position))) throw new CursorError();
    return /** @type {T} */ (position);
  }
}

export class Page {
  /**
   * Build `{ items, nextCursor }` from rows fetched with `LIMIT limit + 1`: the extra row proves
   * another page exists and is dropped; `cursorOf(lastItem)` is the position the next page starts after.
   * @template T
   * @param {T[]} rows Up to `limit + 1` rows in the list's order.
   * @param {number} limit
   * @param {(last: T) => Record<string, string|number|boolean|null>} cursorOf
   * @returns {{ items: T[], nextCursor: string|null }}
   */
  static of(rows, limit, cursorOf) {
    const more = rows.length > limit;
    const items = more ? rows.slice(0, limit) : rows;
    return { items, nextCursor: more && items.length ? Cursor.encode(cursorOf(items[items.length - 1])) : null };
  }

  /**
   * A list `limit` query value: a positive integer up to `max`, `fallback` when absent.
   * @param {unknown} raw
   * @param {{ fallback: number, max: number }} o
   */
  static limit(raw, { fallback, max }) {
    if (raw === undefined || raw === null || raw === '') return fallback;
    const n = typeof raw === 'number' ? raw : Number(String(raw));
    if (!Number.isInteger(n) || n < 1 || n > max) throw new RangeError(`limit must be an integer from 1 to ${max}`);
    return n;
  }
}
