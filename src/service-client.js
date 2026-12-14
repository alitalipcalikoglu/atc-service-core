import { NetGuardError } from './net-guard.js';

/**
 * Thrown by {@link ServiceClient}: the target answered outside 2xx, could not be reached inside the
 * deadline, or was refused by the guard. `code` is the target's own `error.code` when its body is the
 * platform's error envelope, otherwise `HTTP_<status>`, `TIMEOUT`, `NETWORK`, `DEADLINE`,
 * `TARGET_BLOCKED` or `RESPONSE_TOO_LARGE`.
 */
export class ServiceClientError extends Error {
  /**
   * @param {string} message
   * @param {{ code: string, status?: number|null, body?: unknown, retryable: boolean, cause?: unknown }} info
   */
  constructor(message, info) {
    super(message, info.cause === undefined ? undefined : { cause: info.cause });
    this.name = 'ServiceClientError';
    this.code = info.code;
    /** The target's own status (data about the call, never the status of our reply); `null` without a response. */
    this.status = info.status ?? null;
    this.body = info.body;
    /**
     * HTTP status when the error reaches a reply: `504` when the target timed out or the deadline
     * passed, `502` for every other failure of a dependency (its own 4xx included: our caller did
     * nothing wrong).
     */
    this.statusCode = info.code === 'TIMEOUT' || info.code === 'DEADLINE' ? 504 : 502;
    this.retryable = info.retryable;
    /** Delay the target asked for (`Retry-After`), milliseconds; `undefined` when it sent none. @type {number|undefined} */
    this.retryAfterMs = undefined;
  }
}

/**
 * JSON client for one platform service, the shape every consumer used to copy: bearer key, JSON in
 * and out, a per-attempt timeout (one budget for the guard's DNS lookup, connect and response) plus a
 * total deadline, bounded retries with backoff on transient
 * failures (network errors, 408/425/429/5xx, `Retry-After` honoured up to the deadline), and an
 * optional {@link NetGuard} allowlist check before each attempt. The guard is an allowlist here
 * (private addresses, scheme, host list), not address pinning: a caller-supplied URL that must be
 * pinned against DNS rebinding goes through `HttpCaller.send()` instead. Bodies are read whole and
 * capped by `maxResponseBytes`.
 */
export class ServiceClient {
  static RETRYABLE = new Set([408, 425, 429, 500, 502, 503, 504]);

  /**
   * @param {object} o
   * @param {string} o.baseUrl `https://host:port`, no trailing slash needed.
   * @param {string} [o.apiKey] Sent as `Authorization: Bearer`.
   * @param {string} [o.name] Noun for error messages and logs (`atc-media`).
   * @param {number} [o.timeoutMs] Per attempt, default 5000.
   * @param {number} [o.deadlineMs] For the whole call, retries and backoff included, default 15000.
   * @param {number} [o.retries] Extra attempts after the first, default 2.
   * @param {number} [o.backoffMs] First backoff, doubled per retry, default 200 (capped at 5000).
   * @param {number} [o.maxResponseBytes] Default 8 MiB.
   * @param {import('./net-guard.js').NetGuard} [o.guard] Checked before every attempt (DNS included, inside the attempt's budget).
   * @param {Record<string, string>} [o.headers] Sent with every request (`X-Actor`, propagation headers).
   * @param {typeof fetch} [o.fetch]
   * @param {(ms: number) => Promise<void>} [o.sleep]
   * @param {() => number} [o.now]
   */
  constructor({ baseUrl, apiKey = '', name = 'service', timeoutMs = 5_000, deadlineMs = 15_000, retries = 2, backoffMs = 200, maxResponseBytes = 8 * 1024 * 1024, guard, headers = {}, fetch: fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now }) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.apiKey = apiKey;
    this.name = name;
    this.timeoutMs = timeoutMs;
    this.deadlineMs = deadlineMs;
    this.retries = retries;
    this.backoffMs = backoffMs;
    this.maxResponseBytes = maxResponseBytes;
    this.guard = guard ?? null;
    this.headers = headers;
    this.fetch = fetchImpl;
    this.sleep = sleep;
    this.now = now;
  }

  /** @param {string} path @param {RequestOptions} [o] */
  get(path, o) { return this.request('GET', path, o); }
  /** @param {string} path @param {RequestOptions} [o] */
  post(path, o) { return this.request('POST', path, o); }
  /** @param {string} path @param {RequestOptions} [o] */
  put(path, o) { return this.request('PUT', path, o); }
  /** @param {string} path @param {RequestOptions} [o] */
  patch(path, o) { return this.request('PATCH', path, o); }
  /** @param {string} path @param {RequestOptions} [o] */
  delete(path, o) { return this.request('DELETE', path, o); }

  /**
   * @typedef {object} RequestOptions
   * @property {unknown} [body] JSON-serialised when given.
   * @property {Record<string, string|number|boolean|undefined>} [query] Appended as a query string; `undefined` values skipped.
   * @property {Record<string, string>} [headers]
   * @property {string} [idempotencyKey] Sent as `Idempotency-Key`; a retried POST then replays, not repeats.
   * @property {boolean} [retry] Default: GET/PUT/DELETE and any request with an `idempotencyKey` retry; a bare POST/PATCH does not.
   */

  /**
   * One call with retries. Resolves with the parsed JSON body (`null` for 204 or an empty body);
   * rejects with {@link ServiceClientError}.
   * @param {string} method
   * @param {string} path Absolute path on the service (`/v1/files`), optionally with its own query string.
   * @param {RequestOptions} [o]
   * @returns {Promise<any>}
   */
  async request(method, path, o = {}) {
    const url = this.#url(path, o.query);
    const retry = o.retry ?? (method === 'GET' || method === 'PUT' || method === 'DELETE' || Boolean(o.idempotencyKey));
    const attempts = retry ? this.retries + 1 : 1;
    const deadline = this.now() + this.deadlineMs;
    /** @type {Record<string, string>} */
    const headers = { accept: 'application/json', ...this.headers, ...(o.headers ?? {}) };
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;
    if (o.idempotencyKey) headers['idempotency-key'] = o.idempotencyKey;
    const body = o.body === undefined ? undefined : JSON.stringify(o.body);
    if (body !== undefined) headers['content-type'] = 'application/json';
    /** @type {ServiceClientError|undefined} */
    let last;
    for (let attempt = 0; attempt < attempts; attempt++) {
      const left = deadline - this.now();
      if (left <= 0) throw new ServiceClientError(`${this.name}: deadline of ${this.deadlineMs} ms spent${last ? ` (last: ${last.message})` : ''}`, { code: 'DEADLINE', retryable: false, cause: last });
      // One budget per attempt for DNS, connect and response: the guard's lookup races the same
      // signal that later ends the request, and whatever the lookup took is gone from the response.
      const budget = Math.min(this.timeoutMs, left);
      const started = this.now();
      const signal = AbortSignal.timeout(budget);
      try {
        if (this.guard) {
          await this.guard.resolve(url, { signal });
          const remaining = Math.min(budget - (this.now() - started), deadline - this.now());
          if (remaining <= 0 || signal.aborted) throw new ServiceClientError(`${this.name}: no answer within ${budget} ms (address lookup used the budget)`, { code: 'TIMEOUT', retryable: true });
        }
        return await this.#attempt(method, url, headers, body, budget, signal);
      } catch (err) {
        last = ServiceClient.#wrap(err, this.name);
        if (!last.retryable || attempt === attempts - 1) throw last;
        const wait = Math.min(ServiceClient.#retryAfter(last) ?? Math.min(5_000, this.backoffMs * 2 ** attempt), deadline - this.now());
        if (wait <= 0) throw new ServiceClientError(`${this.name}: deadline of ${this.deadlineMs} ms spent (last: ${last.message})`, { code: 'DEADLINE', retryable: false, cause: last });
        await this.sleep(wait);
      }
    }
    throw /** @type {ServiceClientError} */ (last);
  }

  /** @param {string} path @param {RequestOptions['query']} query */
  #url(path, query) {
    const u = new URL(path.startsWith('/') ? `${this.baseUrl}${path}` : `${this.baseUrl}/${path}`);
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined) u.searchParams.set(k, String(v));
    return u.toString();
  }

  /**
   * @param {string} method @param {string} url @param {Record<string, string>} headers @param {string|undefined} body
   * @param {number} timeoutMs The attempt's budget, for the error message.
   * @param {AbortSignal} signal Ends the attempt; started before the address lookup.
   * @returns {Promise<any>}
   */
  async #attempt(method, url, headers, body, timeoutMs, signal) {
    /** @type {Response} */
    let res;
    try {
      res = await this.fetch(url, { method, headers, body, signal, redirect: 'error' });
    } catch (err) {
      const timeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      throw new ServiceClientError(`${this.name}: ${timeout ? `no answer within ${timeoutMs} ms` : `unreachable (${err instanceof Error ? err.message : String(err)})`}`, { code: timeout ? 'TIMEOUT' : 'NETWORK', retryable: true, cause: err });
    }
    const declared = Number(res.headers.get('content-length') ?? 0);
    if (declared > this.maxResponseBytes) throw new ServiceClientError(`${this.name}: response of ${declared} bytes exceeds ${this.maxResponseBytes}`, { code: 'RESPONSE_TOO_LARGE', status: res.status, retryable: false });
    const text = await res.text();
    if (text.length > this.maxResponseBytes) throw new ServiceClientError(`${this.name}: response exceeds ${this.maxResponseBytes} bytes`, { code: 'RESPONSE_TOO_LARGE', status: res.status, retryable: false });
    /** @type {unknown} */
    let parsed = null;
    if (text !== '') {
      try { parsed = JSON.parse(text); } catch { parsed = text; }
    }
    if (res.ok) return parsed;
    const envelope = parsed && typeof parsed === 'object' && 'error' in parsed ? /** @type {any} */ (parsed).error : null;
    const code = typeof envelope?.code === 'string' ? envelope.code : `HTTP_${res.status}`;
    const message = typeof envelope?.message === 'string' ? envelope.message : text.slice(0, 200);
    const e = new ServiceClientError(`${this.name} answered ${res.status} ${code}${message ? `: ${message}` : ''}`, { code, status: res.status, body: parsed, retryable: ServiceClient.RETRYABLE.has(res.status) });
    const ra = res.headers.get('retry-after');
    if (ra) e.retryAfterMs = ServiceClient.parseRetryAfter(ra, this.now()) ?? undefined;
    throw e;
  }

  /** @param {unknown} err @param {string} name */
  static #wrap(err, name) {
    if (err instanceof ServiceClientError) return err;
    if (err instanceof NetGuardError && err.code === 'TIMEOUT') return new ServiceClientError(`${name}: ${err.message}`, { code: 'TIMEOUT', retryable: true, cause: err });
    if (err instanceof NetGuardError) return new ServiceClientError(`${name}: ${err.message}`, { code: 'TARGET_BLOCKED', retryable: err.retryable === true, cause: err });
    return new ServiceClientError(`${name}: ${err instanceof Error ? err.message : String(err)}`, { code: 'NETWORK', retryable: true, cause: err });
  }

  /** @param {ServiceClientError} e */
  static #retryAfter(e) {
    return typeof e.retryAfterMs === 'number' && e.retryAfterMs > 0 ? e.retryAfterMs : null;
  }

  /**
   * `Retry-After` as milliseconds from `now`: a delay in seconds or an HTTP date; `null` when unreadable.
   * @param {string} value @param {number} now
   */
  static parseRetryAfter(value, now) {
    if (/^\d+$/.test(value.trim())) return Number(value.trim()) * 1_000;
    const at = Date.parse(value);
    return Number.isNaN(at) ? null : Math.max(0, at - now);
  }
}
