import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * HMAC-SHA256 request/delivery signing. Header value is `t=<unix seconds>,v2=<hex>[,v2=<hex>]`
 * where `v2 = HMAC(secret, "<t>.<METHOD>\n<path>\n<raw body>")`: one `v2` tag per secret in
 * `secrets`, so a receiver mid-rotation can verify against either the current or the previous
 * secret. Binding method and path means a signed body captured within the tolerance window cannot
 * be replayed against another route or method of the same receiver. `path` is the request path with
 * its query string, without scheme or host, so a proxy that rewrites hosts does not break the
 * signature. `v2` is the only tag produced and the only tag accepted.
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
   * @param {RequestScope} scope Method and path the signature is bound to.
   */
  static sign(body, timestamp, secrets, scope) {
    if (!scope) throw new TypeError('Signer.sign needs the request scope ({ method, path })');
    const payload = Signer.scoped(scope, body);
    return [`t=${timestamp}`, ...secrets.map((s) => `v2=${Signer.digest(s, payload, timestamp).toString('hex')}`)].join(',');
  }

  /** The string a `v2` tag is computed over, apart from the timestamp. @param {RequestScope} scope @param {string} body */
  static scoped({ method, path }, body) {
    return `${method.toUpperCase()}\n${path}\n${body}`;
  }

  /**
   * @param {string[]} secrets Any one of these validates the signature.
   * @param {string} body
   * @param {string} header
   * @param {{ toleranceSec?: number, now?: number, scope: RequestScope }} opts `scope`: the method and
   *   path of the request that was received.
   */
  static verify(secrets, body, header, { toleranceSec = 300, now = Date.now(), scope }) {
    if (!scope) throw new TypeError('Signer.verify needs the request scope ({ method, path })');
    const parts = header.split(',');
    const t = Number(parts[0]?.startsWith('t=') ? parts[0].slice(2) : NaN);
    if (!Number.isInteger(t) || Math.abs(now / 1000 - t) > toleranceSec) return false;
    const payload = Signer.scoped(scope, body);
    return parts.slice(1).some((p) => {
      if (!/^v2=[0-9a-f]{64}$/.test(p)) return false;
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
