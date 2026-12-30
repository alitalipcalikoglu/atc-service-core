import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ResponseBody, ResponseTooLargeError } from '../src/response-body.js';

/** A body of 1 KiB chunks that never ends, and how many were taken from it. */
function endless() {
  const seen = { pulled: 0, cancelled: false };
  const body = new ReadableStream({
    pull(c) { seen.pulled += 1; c.enqueue(new Uint8Array(1024).fill(0x61)); },
    cancel() { seen.cancelled = true; },
  });
  return { res: new Response(body, { status: 500 }), seen };
}

test('ResponseBody.text: the whole body up to the limit, an error above it, and the rest is not read', async () => {
  assert.equal(await ResponseBody.text(new Response('şeker'), 6), 'şeker', 'the limit is in bytes');
  assert.equal(await ResponseBody.text(new Response(null, { status: 204 })), '');
  await assert.rejects(ResponseBody.text(new Response('1234567'), 6), (/** @type {any} */ e) => e instanceof ResponseTooLargeError && e.code === 'RESPONSE_TOO_LARGE' && /6 bytes/.test(e.message));
  const { res, seen } = endless();
  await assert.rejects(ResponseBody.text(res, 4096), ResponseTooLargeError);
  assert.ok(seen.pulled <= 7 && seen.cancelled, `stopped after ${seen.pulled} KiB`);
  const declared = endless();
  await assert.rejects(ResponseBody.text(new Response(declared.res.body, { headers: { 'content-length': '5000' } }), 4096), ResponseTooLargeError);
  assert.ok(declared.seen.pulled <= 1 && declared.seen.cancelled, 'a declared length is refused before reading');
});

test('ResponseBody.json: parsed, a SyntaxError for anything else', async () => {
  assert.deepEqual(await ResponseBody.json(new Response('\ufeff{"a":1}')), { a: 1 });
  await assert.rejects(ResponseBody.json(new Response('<html>')), SyntaxError);
});

test('ResponseBody.snippet and failure: bounded and never reject', async () => {
  const { res, seen } = endless();
  assert.equal((await ResponseBody.snippet(res, 2000)).length, 2000);
  assert.ok(seen.cancelled);
  const broken = () => new Response(new ReadableStream({ start(c) { c.error(new Error('reset')); } }), { status: 502 });
  assert.equal(await ResponseBody.snippet(broken()), '');
  assert.equal(await ResponseBody.failure(broken(), 'atc-media'), 'atc-media responded 502');
  assert.equal(await ResponseBody.failure(new Response('{"error":{"code":"X","message":"no such file"}}', { status: 404 }), 'atc-media'), 'atc-media: no such file');
  assert.equal(await ResponseBody.failure(new Response('{"error":{"message":{}}}', { status: 400 }), 'atc-media'), 'atc-media responded 400');
  assert.equal(await ResponseBody.failure(endless().res, 'atc-media'), 'atc-media responded 500');
  await ResponseBody.discard(new Response(null));
});
