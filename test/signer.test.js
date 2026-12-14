import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Signer } from '../src/signer.js';

const scope = { method: 'post', path: '/v1/hooks/jobs?x=1' };

test('sign/verify round-trip: one v2 tag over method, path and body', () => {
  const secret = 's'.repeat(32);
  const now = 1_700_000_000;
  const header = Signer.sign('body', now, [secret], scope);
  assert.match(header, /^t=\d+,v2=[0-9a-f]{64}$/);
  assert.equal(Signer.digest(secret, 'POST\n/v1/hooks/jobs?x=1\nbody', now).toString('hex'), header.slice(header.indexOf('v2=') + 3), 'method upper-cased, path with query, body');
  const at = { now: now * 1000 };
  assert.equal(Signer.verify([secret], 'body', header, { ...at, scope }), true);
  assert.equal(Signer.verify([secret], 'body', header, { now: (now + 1000) * 1000, scope }), false, 'outside tolerance');
  assert.equal(Signer.verify([secret], 'tampered', header, { ...at, scope }), false);
  assert.equal(Signer.verify([secret], 'body', header, { ...at, scope: { method: 'POST', path: '/v1/other' } }), false, 'another path');
  assert.equal(Signer.verify([secret], 'body', header, { ...at, scope: { method: 'PUT', path: scope.path } }), false, 'another method');
});

test('sign/verify with secret rotation: either the current or the previous secret verifies', () => {
  const current = 'c'.repeat(32);
  const previous = 'p'.repeat(32);
  const now = 1_700_000_000;
  const header = Signer.sign('body', now, [current, previous], scope);
  assert.equal(header.split(',').length, 3, 't= plus two v2= tags');
  const at = { now: now * 1000, scope };
  assert.equal(Signer.verify([current], 'body', header, at), true);
  assert.equal(Signer.verify([previous], 'body', header, at), true);
  assert.equal(Signer.verify(['x'.repeat(32)], 'body', header, at), false);
});

test('verify: malformed headers never throw, just fail', () => {
  const secret = 's'.repeat(32);
  assert.equal(Signer.verify([secret], 'body', '', { scope }), false);
  assert.equal(Signer.verify([secret], 'body', 'garbage', { scope }), false);
  assert.equal(Signer.verify([secret], 'body', 't=notanumber,v2=abc', { scope }), false);
});

test('regression: an unscoped v1 tag (body only) is never accepted', () => {
  const secret = 's'.repeat(32);
  const now = 1_700_000_000;
  const v1 = `t=${now},v1=${Signer.digest(secret, 'body', now).toString('hex')}`;
  assert.equal(Signer.verify([secret], 'body', v1, { now: now * 1000, scope }), false);
  const v1OverScope = `t=${now},v1=${Signer.digest(secret, Signer.scoped(scope, 'body'), now).toString('hex')}`;
  assert.equal(Signer.verify([secret], 'body', v1OverScope, { now: now * 1000, scope }), false, 'the tag name matters, not only the digest');
});

test('regression: sign and verify refuse to run without a scope', () => {
  const secret = 's'.repeat(32);
  assert.throws(() => Signer.sign('body', 1, [secret], /** @type {any} */ (undefined)), TypeError);
  assert.throws(() => Signer.verify([secret], 'body', 't=1,v2=' + '0'.repeat(64), /** @type {any} */ ({})), TypeError);
});
