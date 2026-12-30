import { ProxyChain, ProxyListError } from './proxy-chain.js';

/**
 * Shared configuration primitives: a typed reader over `process.env`, the `ConfigError` every
 * service exits the process on, and the two env-var shapes duplicated across every service —
 * `id:secret[:role[:scope]]` API keys and the `AUDIT_URL`/`AUDIT_API_KEY` pair. Nothing here knows
 * about any one service's specific env var names beyond what is passed in.
 */

/**
 * Invalid configuration. Thrown while the process starts (the service exits on it), never while a
 * request is handled, so it carries no HTTP status.
 */
export class ConfigError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

/** Typed accessors over a raw environment map. Every service builds one over `process.env`. */
export class EnvReader {
  /** @param {NodeJS.ProcessEnv} env */
  constructor(env) {
    this.env = env;
  }

  /** @param {string} name */
  optional(name) {
    return this.env[name]?.trim() ?? '';
  }

  /** @param {string} name */
  required(name) {
    const v = this.optional(name);
    if (v === '') throw new ConfigError(`${name} is required`);
    return v;
  }

  /**
   * @param {string} name
   * @param {number} fallback
   * @param {{ min?: number, max?: number }} [range]
   */
  integer(name, fallback, range = {}) {
    const raw = this.optional(name);
    if (raw === '') return fallback;
    if (!/^-?\d+$/.test(raw)) throw new ConfigError(`${name} must be an integer, got "${raw}"`);
    const n = Number(raw);
    if (!Number.isSafeInteger(n)) throw new ConfigError(`${name} must be an integer within ±2^53, got "${raw}"`);
    if (range.min !== undefined && n < range.min) throw new ConfigError(`${name} must be >= ${range.min}`);
    if (range.max !== undefined && n > range.max) throw new ConfigError(`${name} must be <= ${range.max}`);
    return n;
  }

  /**
   * A TCP port, 1..65535. `0` (an ephemeral port) is accepted only with `ALLOW_EPHEMERAL_PORT=true`,
   * which test helpers set; a production configuration cannot bind an unpredictable port by mistake.
   * @param {string} name
   * @param {number} fallback
   */
  port(name, fallback) {
    const n = this.integer(name, fallback, { min: 0, max: 65_535 });
    if (n === 0 && !this.boolean('ALLOW_EPHEMERAL_PORT', false)) throw new ConfigError(`${name} must be 1..65535 (0 only with ALLOW_EPHEMERAL_PORT=true, for tests)`);
    return n;
  }

  /**
   * An outbound base URL (`*_URL`, webhook targets, callback bases): `https:` only, since traffic
   * between hosts must be encrypted; `http:` is accepted when `ALLOW_INSECURE_URLS=true`, the
   * exception a local install sets. The value is returned trimmed, without a trailing slash.
   * Unset returns `''` unless `required`.
   * @param {string} name
   * @param {{ required?: boolean, allowInsecureVar?: string }} [opts]
   */
  url(name, { required = false, allowInsecureVar = 'ALLOW_INSECURE_URLS' } = {}) {
    const raw = required ? this.required(name) : this.optional(name);
    if (raw === '') return '';
    /** @type {URL} */
    let u;
    try { u = new URL(raw); } catch { throw new ConfigError(`${name} must be an absolute URL, got "${raw}"`); }
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && this.boolean(allowInsecureVar, false))) {
      throw new ConfigError(`${name} must use https (http only with ${allowInsecureVar}=true, for a local install), got "${raw}"`);
    }
    if (u.username || u.password) throw new ConfigError(`${name} must not carry credentials`);
    return raw.replace(/\/+$/, '');
  }

  /**
   * One of a fixed set of words (`LOG_LEVEL`, a mode switch). Case-sensitive, like the rest of the
   * reader; the error lists every allowed value.
   * @template {string} T
   * @param {string} name
   * @param {readonly T[]} values
   * @param {T} fallback
   * @returns {T}
   */
  enum(name, values, fallback) {
    const raw = this.optional(name);
    if (raw === '') return fallback;
    if (!values.includes(/** @type {T} */ (raw))) throw new ConfigError(`${name} must be one of ${values.join(', ')}, got "${raw}"`);
    return /** @type {T} */ (raw);
  }

  /**
   * A duration in milliseconds. Accepts a plain integer (milliseconds, the form every `*_MS` variable
   * has always taken) or an integer with a unit: `ms`, `s`, `m`, `h`, `d` (`30s`, `5m`, `12h`, `7d`).
   * `min`/`max` are milliseconds.
   * @param {string} name
   * @param {number} fallback Milliseconds.
   * @param {{ min?: number, max?: number }} [range]
   */
  duration(name, fallback, range = {}) {
    const raw = this.optional(name);
    if (raw === '') return fallback;
    const m = /^(\d+)(ms|s|m|h|d)?$/.exec(raw);
    if (!m) throw new ConfigError(`${name} must be a duration such as 1500, 30s, 5m, 12h or 7d, got "${raw}"`);
    const ms = Number(m[1]) * EnvReader.UNIT_MS[/** @type {keyof typeof EnvReader.UNIT_MS} */ (m[2] ?? 'ms')];
    if (!Number.isSafeInteger(ms)) throw new ConfigError(`${name} is too large, got "${raw}"`);
    if (range.min !== undefined && ms < range.min) throw new ConfigError(`${name} must be >= ${range.min} ms`);
    if (range.max !== undefined && ms > range.max) throw new ConfigError(`${name} must be <= ${range.max} ms`);
    return ms;
  }

  /** Milliseconds per duration unit. */
  static UNIT_MS = Object.freeze({ ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 });

  /**
   * @param {string} name
   * @param {boolean} fallback
   */
  boolean(name, fallback) {
    const raw = this.optional(name);
    if (raw === '') return fallback;
    if (raw === 'true' || raw === '1') return true;
    if (raw === 'false' || raw === '0') return false;
    throw new ConfigError(`${name} must be true or false, got "${raw}"`);
  }

  /**
   * Comma-separated list, trimmed, empty entries dropped. Covers every service's `csv`/`list`
   * helper: default fallback is the empty string (an unset var yields `[]`), same as every service
   * that calls this with no fallback argument today. An empty or whitespace-only value counts as
   * unset and takes the fallback, the same rule `optional()`/`integer()` apply.
   * @param {string} name
   * @param {string} [fallback]
   */
  list(name, fallback = '') {
    const own = this.optional(name);
    const raw = own === '' ? fallback : own;
    return (raw ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  }
}

/**
 * Parse `id:secret[:role[:scopeList]]` entries, comma separated. Two current shapes are supported
 * by the same function depending on whether `roles` is passed:
 * - `roles` given and `scopePattern` and/or `scopeValidate` given (ratelimit/search/flags today):
 *   role is the 3rd field, defaults to `readwrite`; a 4th field is a `+`-separated scope list.
 *   `scopePattern` rejects a malformed scope ("names an invalid `scopeNoun`"); `scopeValidate`
 *   (e.g. flags checking against its own dynamic `FLAGS_ENVIRONMENTS` list, not a fixed shape)
 *   rejects one not on the caller's list ("names unknown `scopeNoun`"). Both may be given; each is
 *   checked when present. `null` scopes means "every scope".
 * - `roles` given, neither given (geo/audit/scheduler/shortlink/webhook-out today): role only,
 *   `id:secret[:role]` — a 4th field is rejected, there is no scope concept for these services.
 * - `roles` omitted (auth/media/notify today): plain `id:secret`, no role or scope concept at all —
 *   every returned entry has `role: undefined, scopes: null`.
 * @param {string} raw
 * @param {string} envName Used only in error messages.
 * @param {{ roles?: readonly string[], scopePattern?: RegExp, scopeValidate?: (scope: string) => boolean, scopeNoun?: string, minSecretLength?: number }} [opts]
 * @returns {{ id: string, secret: string, role: string|undefined, scopes: string[]|null, expires?: number }[]}
 */
export function parseApiKeys(raw, envName, { roles, scopePattern, scopeValidate, scopeNoun = 'scope', minSecretLength = 32 } = {}) {
  const scopesEnabled = Boolean(scopePattern || scopeValidate);
  const maxParts = !roles ? 2 : (scopesEnabled ? 4 : 3);
  const keys = raw.split(',').map((s) => s.trim()).filter(Boolean).map((rawEntry) => {
    // Optional expiry: `id:secret[:role[:scopes]]@YYYY-MM-DD` (valid through the end of that day, UTC).
    const expiry = /@(\d{4}-\d{2}-\d{2})$/.exec(rawEntry);
    const entry = expiry ? rawEntry.slice(0, expiry.index) : rawEntry;
    const expires = expiry ? Date.parse(`${expiry[1]}T23:59:59.999Z`) : null;
    // `Date.parse` rolls an impossible day over (2024-02-31 → March 2): a typo in an expiry would
    // silently extend the key, so the day is checked against the calendar.
    if (expiry && expires !== null && !Number.isNaN(expires) && new Date(expires).toISOString().slice(0, 10) !== expiry[1]) throw new ConfigError(`${envName} entry "${entry.slice(0, 8)}…" has an invalid expiry date`);
    if (expiry && Number.isNaN(expires)) throw new ConfigError(`${envName} entry "${entry.slice(0, 8)}…" has an invalid expiry date`);
    // Roleless mode splits on the first ":" only, so a secret may itself contain a colon
    // (auth/media/notify's real, consistent parsing today); role/scope mode splits on every ":"
    // since a role and scope list can never contain one.
    if (!roles) {
      const idx = entry.indexOf(':');
      if (idx <= 0) throw new ConfigError(`${envName} entry "${entry.slice(0, 8)}…" must be id:secret`);
      const id = entry.slice(0, idx);
      const secret = entry.slice(idx + 1);
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new ConfigError(`${envName} id "${id}" must match [A-Za-z0-9_-]{1,64}`);
      if (secret.length < minSecretLength) throw new ConfigError(`${envName} secret for "${id}" must be at least ${minSecretLength} characters`);
      return { id, secret, role: undefined, scopes: null, ...(expires === null ? {} : { expires }) };
    }
    const parts = entry.split(':');
    if (parts.length < 2 || parts.length > maxParts) {
      throw new ConfigError(`${envName} entry "${entry.slice(0, 8)}…" must be id:secret[:role${scopesEnabled ? '[:scopes]' : ''}]`);
    }
    const [id, secret, role, scopeList] = parts;
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new ConfigError(`${envName} id "${id}" must match [A-Za-z0-9_-]{1,64}`);
    if (secret.length < minSecretLength) throw new ConfigError(`${envName} secret for "${id}" must be at least ${minSecretLength} characters`);
    const effectiveRole = role || 'readwrite';
    if (!roles.includes(effectiveRole)) throw new ConfigError(`${envName} role for "${id}" must be one of ${roles.join(', ')}`);
    let scopes = null;
    if (scopeList) {
      scopes = scopeList.split('+').map((s) => s.trim()).filter(Boolean);
      for (const s of scopes) {
        if (scopePattern && !scopePattern.test(s)) throw new ConfigError(`${envName} key "${id}" names an invalid ${scopeNoun} "${s}"`);
        if (scopeValidate && !scopeValidate(s)) throw new ConfigError(`${envName} key "${id}" names unknown ${scopeNoun} "${s}"`);
      }
    }
    return { id, secret, role: effectiveRole, scopes, ...(expires === null ? {} : { expires }) };
  });
  if (keys.length === 0) throw new ConfigError(`${envName} must contain at least one key`);
  if (new Set(keys.map((k) => k.id)).size !== keys.length) throw new ConfigError(`${envName} ids must be unique`);
  // Roleless mode (auth/media/notify) never checked secret uniqueness; role/scope mode always has.
  if (roles && new Set(keys.map((k) => k.secret)).size !== keys.length) throw new ConfigError(`${envName} secrets must be unique`);
  return keys;
}

/**
 * `AUDIT_URL` + `AUDIT_API_KEY`: both or neither. Empty return means audit events are not
 * forwarded. The pair of env var names is fixed across every service (never renamed per service).
 * @param {EnvReader} r
 * @returns {{ url: string, apiKey: string }|null}
 */
export function parseAudit(r) {
  // `https:` only, `http:` with ALLOW_INSECURE_URLS=true (see EnvReader#url).
  const url = r.url('AUDIT_URL');
  const apiKey = r.optional('AUDIT_API_KEY');
  if (!url && !apiKey) return null;
  if (!url || !apiKey) throw new ConfigError('AUDIT_URL and AUDIT_API_KEY must be set together');
  if (apiKey.length < 32) throw new ConfigError('AUDIT_API_KEY must be at least 32 characters');
  return { url, apiKey };
}

/**
 * `TARGET_ALLOW_HTTP` / `TARGET_ALLOW_PRIVATE` / `TARGET_ALLOWED_HOSTS`: the outbound-SSRF-guard
 * config shape shared by scheduler and webhook-out (and adopted by any service that calls
 * caller-supplied URLs). Fixed env var names, same as {@link parseAudit}.
 * @param {EnvReader} r
 * @returns {{ allowHttp: boolean, allowPrivate: boolean, allowedHosts: string[] }}
 */
export function parseTarget(r) {
  const allowPrivate = r.boolean('TARGET_ALLOW_PRIVATE', false);
  const allowedHosts = r.list('TARGET_ALLOWED_HOSTS').map((h) => h.toLowerCase());
  if (allowPrivate && allowedHosts.length === 0) throw new ConfigError('TARGET_ALLOWED_HOSTS is required when TARGET_ALLOW_PRIVATE is true');
  return { allowHttp: r.boolean('TARGET_ALLOW_HTTP', false), allowPrivate, allowedHosts };
}

/**
 * `TRUSTED_PROXIES`: addresses and CIDR ranges of the reverse proxies whose forwarding headers count,
 * comma separated (empty = none, the default), the one switch every service of the platform uses to
 * find the client address (see `ProxyChain`). Returns the list in canonical spelling. `TRUST_PROXY` and
 * `TRUST_PROXY_HOPS`, which it replaced, believed any peer, so a value left behind stops the start
 * instead of being ignored.
 * @param {EnvReader} r
 * @returns {string[]}
 */
export function parseTrustedProxies(r) {
  for (const old of ['TRUST_PROXY', 'TRUST_PROXY_HOPS']) {
    if (r.optional(old) !== '') throw new ConfigError(`${old} is no longer supported: remove it and set TRUSTED_PROXIES to the addresses or CIDR ranges of the reverse proxies in front of this service (empty = none)`);
  }
  try {
    return new ProxyChain(r.list('TRUSTED_PROXIES')).trustedProxies;
  } catch (err) {
    if (err instanceof ProxyListError) throw new ConfigError(`TRUSTED_PROXIES: ${err.message}`);
    throw err;
  }
}

/**
 * `ACTOR_KEYS` + `ACTOR_SIGNING_KEY`: the API keys that act for people (the admin console) and the
 * secret (at least 32 characters) their `X-Actor` is signed with; both or neither. See `Actor`.
 * @param {EnvReader} r
 * @param {readonly { id: string, secret: string }[]} apiKeys  The service's parsed keys; `ACTOR_KEYS` may name only these.
 * @returns {{ keys: string[], signingKey: string|null }}
 */
export function parseActors(r, apiKeys) {
  const keys = r.list('ACTOR_KEYS');
  const signingKey = r.optional('ACTOR_SIGNING_KEY');
  if (Boolean(keys.length) !== Boolean(signingKey)) throw new ConfigError('ACTOR_KEYS and ACTOR_SIGNING_KEY must be set together: a named person is only trusted when the signature verifies');
  for (const id of keys) if (!apiKeys.some((k) => k.id === id)) throw new ConfigError(`ACTOR_KEYS names "${id}", which is not a key id in the API keys`);
  if (signingKey && signingKey.length < 32) throw new ConfigError('ACTOR_SIGNING_KEY must be at least 32 characters');
  // Signing exists because the API key alone must not be able to name anyone.
  if (signingKey && apiKeys.some((k) => k.secret === signingKey)) throw new ConfigError('ACTOR_SIGNING_KEY must differ from every API key secret');
  return { keys, signingKey: signingKey || null };
}
