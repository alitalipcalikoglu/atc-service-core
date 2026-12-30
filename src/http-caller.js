import http from 'node:http';
import https from 'node:https';
import { NetGuard, NetGuardError } from './net-guard.js';
import { ServiceClient } from './service-client.js';

/** @typedef {import('./net-guard.js').VettedTarget} VettedTarget */

/**
 * Thrown by {@link HttpCaller.send} and `OutboundCall`. Every current per-service `CallError` (scheduler, webhook-out)
 * has this exact shape; a service can keep re-exporting its own name for it if call sites already
 * `instanceof` against it, since the fields and semantics are unchanged.
 */
export class CallError extends Error {
  /**
   * @param {string} message
   * @param {{ httpStatus?: number|null, response?: string, retryable: boolean, code?: string, retryAfterMs?: number, cause?: unknown }} info
   */
  constructor(message, info) {
    super(message, info.cause === undefined ? undefined : { cause: info.cause });
    this.name = 'CallError';
    /** The upstream's own status (data about the call, never the status of our reply); `null` without a response. */
    this.httpStatus = info.httpStatus ?? null;
    this.response = info.response ?? '';
    this.retryable = info.retryable;
    this.code = info.code;
    /** Delay the target asked for (`Retry-After`, seconds or a date), milliseconds, unbounded; `undefined` when it sent none. */
    this.retryAfterMs = info.retryAfterMs;
    /** HTTP status when the error reaches a reply: `504` for a timeout, the guard's own for an address it refused, `502` for any other upstream failure. */
    this.statusCode = info.cause instanceof NetGuardError ? info.cause.statusCode : info.code === 'TIMEOUT' ? 504 : 502;
  }
}

/**
 * The low-level outbound transport shared by every service that calls a caller/operator-supplied
 * URL: pinned-address connection (the `target.address` a {@link module:./net-guard.js NetGuard}
 * already vetted — TLS SNI and the `Host` header still use the hostname), a timeout, and a bounded
 * response-body capture. This is deliberately *just* the transport: building the method, headers,
 * signature and body is service policy (scheduler signs one way with a bearer-token option,
 * webhook-out signs another way with multi-secret rotation, notify has its own inline variant) and
 * stays in each service's own thin caller class. Services call it through `OutboundCall`, which bounds the
 * address lookup and the request by one budget.
 */
export class HttpCaller {
  static MAX_RESPONSE = 1024;

  /**
   * @param {import('./net-guard.js').VettedTarget} target Already vetted by `NetGuard.resolve()`.
   * @param {string} method
   * @param {Record<string, string>} headers
   * @param {string} body
   * @param {number} timeoutMs
   * @param {string} [label] Noun used in error messages ("target responded 500", "target timed
   *   out"). Default matches scheduler's wording; webhook-out passes `'receiver'` to keep its own.
   * @param {{ signal?: AbortSignal, maxResponse?: number }} [opts] `signal`: aborting it destroys the
   *   request at once and rejects with a non-retryable `CallError` whose `code` is `CANCELLED` (an
   *   operator cancelling an in-flight run); already aborted = rejected before any socket is opened.
   *   `maxResponse`: bytes of the response body kept (default {@link MAX_RESPONSE}); a caller that
   *   needs to parse the body (an OAuth token endpoint) raises it, deliveries keep the snippet.
   * @returns {Promise<{ httpStatus: number, response: string }>} 2xx outcome; rejects with
   *   {@link CallError} otherwise.
   */
  static send(target, method, headers, body, timeoutMs, label = 'target', { signal, maxResponse = HttpCaller.MAX_RESPONSE } = {}) {
    const client = target.url.protocol === 'https:' ? https : http;
    const cancelled = () => new CallError(`${label} call cancelled`, { retryable: false, code: 'CANCELLED' });
    if (signal?.aborted) return Promise.reject(cancelled());
    // Checked for every connection, whoever vetted the target and however long ago. A literal address in
    // the URL is dialled without the pinned lookup, so it is checked as well.
    const dialled = [target.address, target.url.hostname.replace(/^\[|\]$/g, '')];
    if (dialled.some((a) => NetGuard.isMetadataAddress(a))) {
      return Promise.reject(new CallError(`${label} is a link-local or metadata address and is never contacted`, { retryable: false, code: 'PRIVATE_ADDRESS' }));
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      /** @type {NodeJS.Timeout|undefined} */
      let deadline;
      const onAbort = () => {
        const err = cancelled();
        settle(reject, err);
        req.destroy(err);
      };
      /** @param {(v: any) => void} fn @param {any} value */
      const settle = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        signal?.removeEventListener('abort', onAbort);
        fn(value);
      };
      const req = client.request(target.url, {
        method,
        headers,
        timeout: timeoutMs,
        lookup: (_host, opts, cb) => (opts.all
          ? cb(null, [{ address: target.address, family: target.family }])
          : cb(null, target.address, target.family)),
      }, (res) => {
        const status = res.statusCode ?? 0;
        /** @type {Buffer[]} */
        const chunks = [];
        let size = 0;
        const finish = () => {
          const snippet = Buffer.concat(chunks).toString('utf8', 0, maxResponse).replace(/\s+/g, ' ').trim();
          if (status >= 200 && status < 300) return settle(resolve, { httpStatus: status, response: snippet });
          const retryAfter = res.headers['retry-after'];
          const retryAfterMs = retryAfter === undefined ? undefined : ServiceClient.parseRetryAfter(retryAfter, Date.now()) ?? undefined;
          settle(reject, new CallError(`${label} responded ${status}${snippet ? `: ${snippet.slice(0, 200)}` : ''}`, { httpStatus: status, response: snippet, retryable: HttpCaller.isRetryableStatus(status), retryAfterMs }));
        };
        res.on('data', (c) => {
          if (settled) return;
          chunks.push(c);
          size += c.length;
          // The snippet is capped; once it is full the rest of the body is not read at all — the
          // response is destroyed so a multi-gigabyte body cannot hold the slot open.
          if (size >= maxResponse) {
            finish();
            res.destroy();
          }
        });
        res.on('end', finish);
        res.on('error', (err) => settle(reject, new CallError(`response error: ${err.message}`, { retryable: true })));
      });
      const timedOut = () => {
        const err = new CallError(`${label} timed out after ${timeoutMs}ms`, { retryable: true, code: 'TIMEOUT' });
        settle(reject, err);
        req.destroy(err);
      };
      // `timeout` on the request is socket-idle only: a peer that drips one byte per second never
      // trips it. The deadline below bounds the whole exchange (connect, headers and body).
      deadline = setTimeout(timedOut, timeoutMs);
      req.on('timeout', timedOut);
      req.on('error', (err) => settle(reject, err instanceof CallError ? err : new CallError(`request error: ${err.message}`, { retryable: true, code: /** @type {{ code?: string }} */ (err).code })));
      signal?.addEventListener('abort', onAbort, { once: true });
      req.end(body);
    });
  }

  /** Whether a failed call with this status may succeed later. @param {number} status */
  static isRetryableStatus(status) {
    return status === 408 || status === 425 || status === 429 || status >= 500;
  }
}
