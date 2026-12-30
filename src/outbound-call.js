import { CallError, HttpCaller } from './http-caller.js';
import { NetGuardError } from './net-guard.js';

/** @typedef {import('./net-guard.js').NetGuard} NetGuard */
/** @typedef {import('./net-guard.js').VettedTarget} VettedTarget */
/** @typedef {(target: VettedTarget, method: string, headers: Record<string, string>, body: string, timeoutMs: number, label?: string, opts?: { signal?: AbortSignal, maxResponse?: number }) => Promise<any>} Transport */

/**
 * One time budget for a call to a guarded address: the address lookup, the connect and the response
 * body share `timeoutMs`, counted from the constructor. The lookup races the budget, and the request
 * gets what the lookup left. A resolver that never answers therefore ends the call on time, and nothing
 * is sent after it.
 *
 * Every failure is a {@link CallError}. One of the lookup keeps the guard's `code`, `retryable` and
 * `statusCode` and carries the `NetGuardError` as `cause`. A spent budget is `TIMEOUT` (retryable) and
 * names the whole budget, whatever part of the call used it up. A caller that gave up is `CANCELLED`.
 *
 * Several attempts can share the budget: call {@link send} again on the same object while {@link left}
 * is above zero. For a connection that is not HTTP, use {@link resolve} and {@link left}.
 */
export class OutboundCall {
  /** @type {AbortSignal} */ #deadline;
  /** @type {AbortSignal|undefined} */ #signal;
  /** @type {number} */ #endsAt;

  /**
   * @param {object} o
   * @param {number} o.timeoutMs  Budget of the whole call.
   * @param {string} [o.label]    Noun used in error messages; '' for none.
   * @param {AbortSignal} [o.signal]  The caller giving up (a cancelled run, a shutdown).
   */
  constructor({ timeoutMs, label = 'target', signal }) {
    this.timeoutMs = timeoutMs;
    this.label = label;
    this.#signal = signal;
    this.#endsAt = performance.now() + timeoutMs;
    this.#deadline = AbortSignal.timeout(timeoutMs);
  }

  /** What is left of the budget, whole milliseconds, never below 0. */
  get left() {
    return Math.max(0, Math.floor(this.#endsAt - performance.now()));
  }

  /** The error of a spent budget. @param {string} [during] What used it up. @returns {CallError} */
  timeout(during = '') {
    return new CallError(this.#say(`timed out after ${this.timeoutMs}ms${during && ` ${during}`}`), { retryable: true, code: 'TIMEOUT' });
  }

  /**
   * Check the URL and look its address up, inside the budget.
   * @param {NetGuard} guard @param {string} url
   * @returns {Promise<VettedTarget>}
   */
  async resolve(guard, url) {
    /** @type {VettedTarget} */
    let target;
    try {
      target = await guard.resolve(url, { signal: this.#signal ? AbortSignal.any([this.#signal, this.#deadline]) : this.#deadline });
    } catch (err) {
      if (!(err instanceof NetGuardError)) throw err;
      if (err.code === 'TIMEOUT') throw this.timeout('resolving the address');
      if (err.code === 'ABORTED') throw new CallError(this.#say('call cancelled'), { retryable: false, code: 'CANCELLED', cause: err });
      throw new CallError(err.message, { retryable: err.retryable, code: err.code, cause: err });
    }
    if (this.left === 0) throw this.timeout('resolving the address');
    return target;
  }

  /**
   * Look the address up and send one request with what is left of the budget.
   * @param {NetGuard} guard
   * @param {string} url
   * @param {object} o
   * @param {string} [o.method]  Default `POST`.
   * @param {Record<string, string>|((target: VettedTarget) => Record<string, string>)} o.headers
   *   A function runs after the lookup, just before the request: a signature then carries the time of sending.
   * @param {string} [o.body]
   * @param {number} [o.maxResponse]  Bytes of the answer kept, see {@link HttpCaller.send}.
   * @param {Transport} [o.transport]  Default {@link HttpCaller.send}; tests pass their own.
   * @returns {Promise<{ httpStatus: number, response: string }>}
   */
  async send(guard, url, { method = 'POST', headers, body = '', maxResponse, transport = HttpCaller.send }) {
    const target = await this.resolve(guard, url);
    const sent = typeof headers === 'function' ? headers(target) : headers;
    try {
      return await transport(target, method, sent, body, this.left, this.label || 'target', { signal: this.#signal, maxResponse });
    } catch (err) {
      // The request ran on what the lookup left; the error names the budget the caller configured.
      if (err instanceof CallError && err.code === 'TIMEOUT') throw this.timeout();
      throw err;
    }
  }

  /** @param {string} text */
  #say(text) {
    return this.label ? `${this.label} ${text}` : text;
  }
}
