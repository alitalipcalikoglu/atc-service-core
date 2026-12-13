import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConfigError, EnvReader, parseApiKeys, parseAudit, parseTarget } from '../src/config.js';

test('EnvReader: optional/required/integer/boolean/list', () => {
  const r = new EnvReader({ A: '  x  ', N: '5', B1: 'true', B2: '0', L: 'a, b ,,c' });
  assert.equal(r.optional('A'), 'x');
  assert.equal(r.optional('MISSING'), '');
  assert.equal(r.required('A'), 'x');
  assert.throws(() => r.required('MISSING'), ConfigError);
  assert.equal(r.integer('N', 1), 5);
  assert.equal(r.integer('MISSING', 7), 7);
  assert.throws(() => r.integer('A', 1), ConfigError, 'non-numeric');
  assert.throws(() => new EnvReader({ N: '5' }).integer('N', 1, { max: 4 }), ConfigError, 'above max');
  assert.equal(r.boolean('B1', false), true);
  assert.equal(r.boolean('B2', true), false);
  assert.equal(r.boolean('MISSING', true), true);
  assert.throws(() => r.boolean('A', false), ConfigError, 'not true/false/1/0');
  assert.deepEqual(r.list('L'), ['a', 'b', 'c'], 'empty entries dropped');
  assert.deepEqual(r.list('MISSING'), []);
  assert.deepEqual(r.list('MISSING', 'x,y'), ['x', 'y'], 'explicit fallback (media\'s csv signature)');
});

test('parseApiKeys: roleless id:secret format (auth/media/notify today) — splits on the first ":" only', () => {
  const keys = parseApiKeys('svc:' + 's'.repeat(32), 'MEDIA_API_KEYS');
  assert.deepEqual(keys, [{ id: 'svc', secret: 's'.repeat(32), role: undefined, scopes: null }]);
  // A secret may itself contain a colon (auth/media/notify's real parsing splits on the first ":"
  // only, unlike role/scope mode); everything after the id's colon is the secret, verbatim.
  const withColon = parseApiKeys('svc:' + 's'.repeat(30) + ':x', 'MEDIA_API_KEYS');
  assert.equal(withColon[0].secret, 's'.repeat(30) + ':x');
  assert.throws(() => parseApiKeys(':' + 's'.repeat(32), 'MEDIA_API_KEYS'), ConfigError, 'empty id is rejected');
  assert.throws(() => parseApiKeys('svc-only', 'MEDIA_API_KEYS'), ConfigError, 'no colon at all is rejected');
  // auth/media/notify never enforced secret uniqueness (only id uniqueness); role/scope mode does.
  assert.doesNotThrow(() => parseApiKeys(`a:${'s'.repeat(32)},b:${'s'.repeat(32)}`, 'MEDIA_API_KEYS'), 'roleless mode allows two ids sharing one secret');
  assert.throws(() => parseApiKeys(`a:${'s'.repeat(32)}:read,b:${'s'.repeat(32)}:read`, 'X_API_KEYS', { roles: ['read', 'readwrite'] }), ConfigError, 'role mode still rejects a shared secret');
});

test('parseApiKeys: role[:scopes] format (ratelimit/geo/flags/search/scheduler/webhook-out/shortlink/audit)', () => {
  const roles = ['read', 'write', 'readwrite'];
  const [k1] = parseApiKeys('id1:' + 'a'.repeat(32), 'X_API_KEYS', { roles });
  assert.equal(k1.role, 'readwrite', 'role defaults to readwrite');
  assert.equal(k1.scopes, null);

  const [k2] = parseApiKeys('id2:' + 'b'.repeat(32) + ':read:foo+bar', 'X_API_KEYS', { roles, scopePattern: /^[a-z]+$/ });
  assert.equal(k2.role, 'read');
  assert.deepEqual(k2.scopes, ['foo', 'bar']);

  assert.throws(() => parseApiKeys('id:' + 'a'.repeat(32) + ':bogus', 'X_API_KEYS', { roles }), ConfigError, 'role not in roles list');
  assert.throws(() => parseApiKeys('id:' + 'a'.repeat(32) + ':bogus', 'X_API_KEYS', { roles, roleErrorMessage: (rs) => `must be ${rs.slice(0, -1).join(', ')} or ${rs.at(-1)}` }), (/** @type {any} */ e) => /must be read, write or readwrite/.test(e.message), 'roleErrorMessage overrides the default wording (search/flags/shortlink compat)');
  assert.throws(() => parseApiKeys('id:' + 'a'.repeat(32) + ':read:BAD', 'X_API_KEYS', { roles, scopePattern: /^[a-z]+$/ }), ConfigError, 'scope fails pattern');
  assert.throws(() => parseApiKeys('id:' + 'a'.repeat(32) + ':read:BAD', 'RATELIMIT_API_KEYS', { roles, scopePattern: /^[a-z]+$/, scopeNoun: 'policy' }), (/** @type {any} */ e) => /invalid policy/.test(e.message), 'scopeNoun customizes the error wording per service (ratelimit says "policy", search says "index")');
  assert.throws(() => parseApiKeys('short:tooshort', 'X_API_KEYS', { roles }), ConfigError, 'secret under minSecretLength');
  assert.throws(() => parseApiKeys('', 'X_API_KEYS', { roles }), ConfigError, 'no keys at all');
  assert.throws(() => parseApiKeys(`a:${'x'.repeat(32)},a:${'y'.repeat(32)}`, 'X_API_KEYS', { roles }), ConfigError, 'duplicate id');
  assert.throws(() => parseApiKeys(`a:${'x'.repeat(32)},b:${'x'.repeat(32)}`, 'X_API_KEYS', { roles }), ConfigError, 'duplicate secret');
});

test('parseApiKeys: roles given, no scopePattern (geo/audit/scheduler/shortlink/webhook-out today) — role only, a 4th field is rejected', () => {
  const roles = ['read', 'write', 'readwrite'];
  const [k] = parseApiKeys('id:' + 'a'.repeat(32) + ':read', 'GEO_API_KEYS', { roles });
  assert.deepEqual(k, { id: 'id', secret: 'a'.repeat(32), role: 'read', scopes: null });
  assert.throws(() => parseApiKeys('id:' + 'a'.repeat(32) + ':read:extra', 'GEO_API_KEYS', { roles }), (/** @type {any} */ e) => /id:secret\[:role\]$/.test(e.message), 'no scope concept: message has no [:scopes] suffix, a 4th part is rejected outright');
});

test('parseApiKeys: scopeValidate against a dynamic list (flags\' FLAGS_ENVIRONMENTS, not a fixed pattern)', () => {
  const roles = ['read', 'write', 'readwrite'];
  const environments = ['dev', 'staging', 'prod'];
  const [k] = parseApiKeys('id:' + 'a'.repeat(32) + ':read:dev+staging', 'FLAGS_API_KEYS', { roles, scopeValidate: (e) => environments.includes(e), scopeNoun: 'environment' });
  assert.deepEqual(k.scopes, ['dev', 'staging']);
  assert.throws(() => parseApiKeys('id:' + 'a'.repeat(32) + ':read:qa', 'FLAGS_API_KEYS', { roles, scopeValidate: (e) => environments.includes(e), scopeNoun: 'environment' }), (/** @type {any} */ e) => /names unknown environment "qa"/.test(e.message));
});

test('parseApiKeys: extra roles/scope-less services (ratelimit\'s "check" role, webhook-out\'s "publish" role) are just data', () => {
  const [k] = parseApiKeys('id:' + 'a'.repeat(32) + ':check', 'RATELIMIT_API_KEYS', { roles: ['check', 'read', 'write', 'readwrite'] });
  assert.equal(k.role, 'check');
});

test('parseAudit: both-or-neither AUDIT_URL/AUDIT_API_KEY', () => {
  assert.equal(parseAudit(new EnvReader({})), null);
  assert.throws(() => parseAudit(new EnvReader({ AUDIT_URL: 'https://a.test' })), ConfigError, 'url without key');
  assert.throws(() => parseAudit(new EnvReader({ AUDIT_API_KEY: 'k'.repeat(32) })), ConfigError, 'key without url');
  assert.throws(() => parseAudit(new EnvReader({ AUDIT_URL: 'not-a-url', AUDIT_API_KEY: 'k'.repeat(32) })), ConfigError);
  assert.throws(() => parseAudit(new EnvReader({ AUDIT_URL: 'https://a.test', AUDIT_API_KEY: 'short' })), ConfigError);
  assert.deepEqual(parseAudit(new EnvReader({ AUDIT_URL: 'https://a.test///', AUDIT_API_KEY: 'k'.repeat(32) })), { url: 'https://a.test', apiKey: 'k'.repeat(32) }, 'trailing slashes stripped');
  assert.throws(() => parseAudit(new EnvReader({ AUDIT_URL: 'http://a.test', AUDIT_API_KEY: 'k'.repeat(32) })), /ALLOW_INSECURE_URLS/, 'http needs the local-install exception');
  assert.equal(parseAudit(new EnvReader({ AUDIT_URL: 'http://127.0.0.1:3006', AUDIT_API_KEY: 'k'.repeat(32), ALLOW_INSECURE_URLS: 'true' }))?.url, 'http://127.0.0.1:3006');
});

test('parseTarget: TARGET_ALLOW_HTTP/TARGET_ALLOW_PRIVATE/TARGET_ALLOWED_HOSTS', () => {
  assert.deepEqual(parseTarget(new EnvReader({})), { allowHttp: false, allowPrivate: false, allowedHosts: [] });
  assert.deepEqual(parseTarget(new EnvReader({ TARGET_ALLOW_HTTP: 'true', TARGET_ALLOW_PRIVATE: 'true', TARGET_ALLOWED_HOSTS: 'Internal.test' })), { allowHttp: true, allowPrivate: true, allowedHosts: ['internal.test'] }, 'hosts lower-cased');
  assert.throws(() => parseTarget(new EnvReader({ TARGET_ALLOW_PRIVATE: 'true' })), ConfigError, 'allowPrivate requires at least one allowed host');
});

test('EnvReader.list: an empty or whitespace-only value counts as unset and takes the fallback (same rule as optional/integer)', () => {
  assert.deepEqual(new EnvReader({ L: '' }).list('L', 'x,y'), ['x', 'y']);
  assert.deepEqual(new EnvReader({ L: '   ' }).list('L', 'x,y'), ['x', 'y']);
  assert.deepEqual(new EnvReader({ L: 'a' }).list('L', 'x,y'), ['a']);
});

test('EnvReader.integer: rejects values beyond Number.MAX_SAFE_INTEGER', () => {
  assert.throws(() => new EnvReader({ N: '9007199254740993' }).integer('N', 1), ConfigError);
  assert.equal(new EnvReader({ N: '9007199254740991' }).integer('N', 1), Number.MAX_SAFE_INTEGER);
});

test('parseApiKeys: an expiry day that does not exist in its month is rejected, not rolled over', () => {
  const secret = 's'.repeat(32);
  assert.throws(() => parseApiKeys(`k:${secret}@2024-02-31`, 'KEYS'), /invalid expiry date/);
  assert.throws(() => parseApiKeys(`k:${secret}@2024-13-01`, 'KEYS'), /invalid expiry date/);
  assert.equal(parseApiKeys(`k:${secret}@2024-02-29`, 'KEYS')[0].expires, Date.parse('2024-02-29T23:59:59.999Z'));
});

test('EnvReader.port: 1..65535; 0 only with ALLOW_EPHEMERAL_PORT=true', () => {
  assert.equal(new EnvReader({ PORT: '3000' }).port('PORT', 1), 3000);
  assert.equal(new EnvReader({}).port('PORT', 3900), 3900);
  assert.throws(() => new EnvReader({ PORT: '0' }).port('PORT', 1), (e) => e instanceof ConfigError && /ALLOW_EPHEMERAL_PORT/.test(e.message));
  assert.equal(new EnvReader({ PORT: '0', ALLOW_EPHEMERAL_PORT: 'true' }).port('PORT', 1), 0);
  assert.throws(() => new EnvReader({ PORT: '70000' }).port('PORT', 1), ConfigError);
});

test('EnvReader.url: https only, http with ALLOW_INSECURE_URLS=true, no credentials, trailing slash dropped', () => {
  assert.equal(new EnvReader({ U: 'https://media.example.com/' }).url('U'), 'https://media.example.com');
  assert.equal(new EnvReader({}).url('U'), '');
  assert.throws(() => new EnvReader({}).url('U', { required: true }), /U is required/);
  assert.throws(() => new EnvReader({ U: 'http://127.0.0.1:3003' }).url('U'), (e) => e instanceof ConfigError && /ALLOW_INSECURE_URLS/.test(e.message));
  assert.equal(new EnvReader({ U: 'http://127.0.0.1:3003', ALLOW_INSECURE_URLS: 'true' }).url('U'), 'http://127.0.0.1:3003');
  assert.throws(() => new EnvReader({ U: 'ftp://x' , ALLOW_INSECURE_URLS: 'true' }).url('U'), ConfigError);
  assert.throws(() => new EnvReader({ U: 'not a url' }).url('U'), /absolute URL/);
  assert.throws(() => new EnvReader({ U: 'https://user:pw@h' }).url('U'), /credentials/);
});

test('EnvReader.enum and EnvReader.duration', () => {
  const r = new EnvReader({ MODE: 'strict', BAD: 'loose', D1: '1500', D2: '30s', D3: '5m', D4: '12h', D5: '7d', D6: '250ms', DBAD: '5 minutes', DBIG: '99999999999999999d' });
  assert.equal(r.enum('MODE', ['strict', 'lenient'], 'lenient'), 'strict');
  assert.equal(r.enum('MISSING', ['strict', 'lenient'], 'lenient'), 'lenient');
  assert.throws(() => r.enum('BAD', ['strict', 'lenient'], 'lenient'), /BAD must be one of strict, lenient, got "loose"/);
  assert.deepEqual(['D1', 'D2', 'D3', 'D4', 'D5', 'D6'].map((n) => r.duration(n, 0)), [1500, 30_000, 300_000, 43_200_000, 604_800_000, 250]);
  assert.equal(r.duration('MISSING', 42), 42);
  assert.throws(() => r.duration('DBAD', 0), /DBAD must be a duration such as 1500, 30s, 5m, 12h or 7d/);
  assert.throws(() => r.duration('DBIG', 0), /DBIG is too large/);
  assert.throws(() => r.duration('D2', 0, { min: 60_000 }), /D2 must be >= 60000 ms/);
  assert.throws(() => r.duration('D5', 0, { max: 86_400_000 }), /D5 must be <= 86400000 ms/);
});
