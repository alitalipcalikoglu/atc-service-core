import { Ids } from './ids.js';

/**
 * What a log line may say about a request or an error. URLs, error texts and error properties carry
 * other people's data (addresses, search terms) and credentials (link tokens, signatures, keys), so a
 * line is built from what is known to be harmless instead of masking what is known to be sensitive: a
 * new route or a new error needs no entry anywhere to be safe.
 *
 * - `req`: the route's pattern (`/v1/suppressions/:email`), never the URL. Only a parameter that is one
 *   of this platform's generated ids ({@link Ids}) is filled in. The query string, and the path of a
 *   request no route matched, are left out.
 * - `err` / `error`: type, message, stack, cause and a fixed list of technical properties.
 * - The message and every text of an error go through {@link LogFields.text}.
 *
 * Used by `requestOptions` (pino serializers) and by `ConsoleLogger`. atc-gateway, which has no
 * dependency on this package, has its own copy of the text rules.
 */
export class LogFields {
  /** Logged instead of a path no route matched. */
  static NO_ROUTE = '(no route)';
  /** Longest text kept; a stack is longer than any message worth reading. */
  static MAX_TEXT = 8_192;
  /** Causes followed before the chain is cut. */
  static MAX_CAUSES = 4;
  /** Error properties that describe the failure and never its data. */
  static ERROR_FIELDS = Object.freeze(['code', 'statusCode', 'status', 'httpStatus', 'retryable', 'syscall', 'address', 'port', 'errcode', 'errstr']);

  /** Serializers by log key, for pino and {@link LogFields.apply}. */
  static serializers = Object.freeze({
    /** @param {any} v */ req: (v) => LogFields.request(v),
    /** @param {any} v */ res: (v) => ({ statusCode: v?.statusCode }),
    /** @param {unknown} v */ err: (v) => LogFields.error(v),
    /** @param {unknown} v */ error: (v) => LogFields.error(v),
  });

  /** @param {any} request A Fastify request. */
  static request(request) {
    return { method: request.method, url: LogFields.route(request), host: request.host, remoteAddress: request.ip, remotePort: request.socket?.remotePort };
  }

  /** The matched route with its generated ids filled in. @param {any} request */
  static route(request) {
    const pattern = request.routeOptions?.url;
    if (typeof pattern !== 'string') return LogFields.NO_ROUTE;
    return pattern.replace(/:(\w+)/g, (name, key) => {
      const value = request.params?.[key];
      return typeof value === 'string' && Ids.ANY.test(value) ? value : name;
    });
  }

  /**
   * @param {unknown} err
   * @param {number} [depth]
   * @returns {unknown}
   */
  static error(err, depth = 0) {
    if (err === null || err === undefined || typeof err === 'number' || typeof err === 'boolean') return err;
    if (typeof err !== 'object') return LogFields.text(String(err));
    const e = /** @type {Record<string, unknown>} */ (err);
    /** @type {Record<string, unknown>} */
    const out = { type: err.constructor?.name ?? 'Object' };
    if (typeof e.message === 'string') out.message = LogFields.text(e.message);
    if (typeof e.stack === 'string') out.stack = LogFields.text(e.stack);
    for (const field of LogFields.ERROR_FIELDS) {
      const value = e[field];
      if (typeof value === 'string') out[field] = LogFields.text(value);
      else if (typeof value === 'number' || typeof value === 'boolean') out[field] = value;
    }
    if (e.cause !== undefined && depth < LogFields.MAX_CAUSES) out.cause = LogFields.error(e.cause, depth + 1);
    return out;
  }

  /**
   * A free text without the parts that carry data: URLs keep scheme and host; query strings, request
   * paths (as Fastify writes them: in quotation marks, or after the method and a colon), e-mail
   * addresses, bearer tokens and the input a JSON parser quotes are cut out. Every pattern is bounded,
   * so a hostile text costs linear time.
   * @param {string} text
   */
  static text(text) {
    const head = text.slice(0, LogFields.MAX_TEXT);
    // Looked for first: without the ending, the pattern would be tried from every quotation mark.
    return (head.includes('" is not valid JSON') ? head.replace(/"[^]*" is not valid JSON/, '"…" is not valid JSON') : head)
      .replace(/\b(?!file:|node:)([a-z][a-z0-9+.-]{1,15}:\/\/)(?:[^\s/?#@"'<>]{0,256}@)?([^\s/?#@"'<>()]{1,255})(?:[/?#][^\s"'<>]*)?/gi, (_all, scheme, host) => `${scheme}${host}/…`)
      .replace(/"\/[^\s"]*"/g, '"/…"')
      .replace(/\b([A-Z]{3,7}):\/[^\s"]*/g, '$1:/…')
      .replace(/\?[^\s"'<>=?]{1,128}=[^\s"'<>]*/g, '?…')
      .replace(/\bbearer\s+[^\s"',]+/gi, 'Bearer …')
      .replace(/[^\s"'<>,;:()/@=]{1,64}(?:@|%40)[^\s"'<>,;:()/@]{1,255}/gi, '…');
  }

  /**
   * pino's `logMethod` hook: cleans the message. Without one pino takes over `err.message` as it
   * stands, past the serializer, so the cleaned text is passed along instead.
   * @this {import('fastify').FastifyBaseLogger}
   * @param {any[]} args @param {(...args: any[]) => void} method
   */
  static logMethod(args, method) {
    const at = typeof args[0] === 'string' ? 0 : 1;
    const text = args[at] ?? (args[0] instanceof Error ? args[0] : args[0]?.err)?.message;
    if (typeof text === 'string') args[at] = LogFields.text(text);
    method.apply(this, args);
  }

  /** The fields of one log call, each passed through its serializer. @param {object} fields */
  static apply(fields) {
    /** @type {Record<string, unknown>} */
    const out = { ...fields };
    for (const [key, serialize] of Object.entries(LogFields.serializers)) if (out[key] !== undefined && out[key] !== null) out[key] = serialize(out[key]);
    return out;
  }
}
