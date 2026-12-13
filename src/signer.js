import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * HMAC-SHA256 request/delivery signing. Header value is `t=<unix seconds>,v1=<hex>[,v1=<hex>]`
 * where `v1 = HMAC(secret, "<t>.<raw body>")` — one `v1` tag per secret in `secrets`, so a receiver
 * mid-rotation can verify against either the current or the previous secret. A single-secret caller
 * (`sign(body, ts, [secret])`) produces byte-identical output to a signer with no rotation concept
 * at all: this is webhook-out's design, generalized to also cover scheduler's single-secret case
 * without changing scheduler's wire format.
 *
 * With a request scope (`{ method, path }`) the tags are `v2` and cover
 * `"<t>.<METHOD>\n<path>\n<raw body>"`, so a signed body captured within the tolerance window
 * cannot be replayed against another route or method of the same receiver. A receiver verifying
 * with a scope accepts `v2` tags only, unless it passes `acceptUnscoped: true` to keep taking `v1`
 * from senders of the previous release. `path` is the request path with its query string, without
 * scheme or host, so a proxy that rewrites hosts does not break the signature.
 *
 * The header *name* is deliberately not owned by this class — every service keeps its own constant
 * (`x-scheduler-signature`, `x-webhook-signature`, ...) and sets it itself; only the value format
 * and the constant-time verification are shared.
 */
export class Signer {
  /** @typedef {{ method: string, path: string }} RequestScope */

  /**
   * @param {string} body
   * @param {number} timestamp Unix seconds.
   * @param {string[]} secrets Current first, then the previous one while it is still valid.
   * @param {RequestScope} [scope] Method and path to bind the signature to (`v2` tags).
   */
  static sign(body, timestamp, secrets, scope) {
    const tag = scope ? 'v2' : 'v1';
    const payload = scope ? Signer.scoped(scope, body) : body;
    return [`t=${timestamp}`, ...secrets.map((s) => `${tag}=${Signer.digest(s, payload, timestamp).toString('hex')}`)].join(',');
  }

  /** The string a scoped (`v2`) tag is computed over, apart from the timestamp. @param {RequestScope} scope @param {string} body */
  static scoped({ method, path }, body) {
    return `${method.toUpperCase()}\n${path}\n${body}`;
  }

  /**
   * @param {string[]} secrets Any one of these validates the signature.
   * @param {string} body
   * @param {string} header
   * @param {{ toleranceSec?: number, now?: number, scope?: RequestScope, acceptUnscoped?: boolean }} [opts]
   *   `scope`: verify `v2` tags over method, path and body. `acceptUnscoped`: with a scope, also take a
   *   `v1` tag over the body alone (one release of compatibility with older senders).
   */
  static verify(secrets, body, header, { toleranceSec = 300, now = Date.now(), scope, acceptUnscoped = false } = {}) {
    const parts = header.split(',');
    const t = Number(parts[0]?.startsWith('t=') ? parts[0].slice(2) : NaN);
    if (!Number.isInteger(t) || Math.abs(now / 1000 - t) > toleranceSec) return false;
    return parts.slice(1).some((p) => {
      if (!/^v[12]=[0-9a-f]{64}$/.test(p)) return false;
      const v2 = p.startsWith('v2=');
      if (v2 && !scope) return false;
      if (!v2 && scope && !acceptUnscoped) return false;
      const payload = v2 ? Signer.scoped(/** @type {RequestScope} */ (scope), body) : body;
      const given = Buffer.from(p.slice(3), 'hex');
      return secrets.some((secret) => {
        const expected = Signer.digest(secret, payload, t);
        return given.length === expected.length && timingSafeEqual(given, expected);
      });
    });
  }

  /** @param {string} secret @param {string} body @param {number} t */
  static digest(secret, body, t) {
    return createHmac('sha256', secret).update(`${t}.${body}`).digest();
  }
}
