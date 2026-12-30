import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LogStream } from '../src/log-stream.js';
import { requestOptions } from '../src/fastify-helpers.js';

/**
 * A fake output whose reader can be stalled: async writes park until `release()`, partial writes
 * are simulated with `chunk`, and `eagain` makes the next N writes fail as a full non-blocking pipe.
 */
function fakeFs({ chunk = Infinity } = {}) {
  const out = /** @type {Buffer[]} */ ([]);
  /** @type {(() => void)[]} */
  let parked = [];
  const state = { stalled: false, eagain: 0, syncEagain: 0, out, parked: () => parked.length };
  const fs = {
    /** @param {number} _fd @param {Buffer} buf @param {number} off @param {number} len @param {null} _pos @param {(err: NodeJS.ErrnoException|null, n: number) => void} cb */
    write(_fd, buf, off, len, _pos, cb) {
      const run = () => {
        if (state.eagain > 0) { state.eagain--; return cb(Object.assign(new Error('again'), { code: 'EAGAIN' }), 0); }
        const n = Math.min(len, chunk);
        out.push(Buffer.from(buf.subarray(off, off + n)));
        cb(null, n);
      };
      if (state.stalled) parked.push(run); else setImmediate(run);
    },
    /** @param {number} _fd @param {Buffer} buf */
    writeSync(_fd, buf) {
      if (state.syncEagain > 0) { state.syncEagain--; throw Object.assign(new Error('again'), { code: 'EAGAIN' }); }
      const n = Math.min(buf.length, chunk);
      out.push(Buffer.from(buf.subarray(0, n)));
      return n;
    },
    release() { state.stalled = false; const p = parked; parked = []; for (const r of p) r(); },
  };
  return { fs: /** @type {any} */ (fs), state, text: () => Buffer.concat(out).toString('utf8') };
}

const until = async (/** @type {() => boolean} */ cond) => { for (let i = 0; i < 500 && !cond(); i++) await new Promise((r) => setTimeout(r, 2)); };

test('LogStream: a stalled reader holds at most maxBufferBytes; lines beyond are dropped and reported once it drains', async () => {
  const f = fakeFs();
  f.state.stalled = true;
  const s = new LogStream({ fd: 1, maxBufferBytes: 1000, fs: f.fs, now: () => 1 });
  const line = `${'x'.repeat(99)}\n`; // 100 bytes
  for (let i = 0; i < 50; i++) assert.equal(s.write(line), true, 'write never pushes back on the caller');
  assert.ok(s.buffered <= 1000, `buffered ${s.buffered} stays within the bound`);
  assert.equal(s.droppedTotal, 40, '10 lines fit, 40 dropped');
  f.fs.release();
  await until(() => !s.writing && f.text().includes('dropped'));
  const lines = f.text().trimEnd().split('\n');
  assert.equal(lines.filter((l) => l === line.trimEnd()).length, 10);
  assert.deepEqual(JSON.parse(/** @type {string} */ (lines.at(-1))), { level: 40, time: 1, dropped: 40, msg: 'log lines dropped: the log reader fell behind' });
  assert.equal(s.buffered, 0);
});

test('LogStream: partial writes and EAGAIN keep every byte in order', async () => {
  const f = fakeFs({ chunk: 7 });
  f.state.eagain = 3;
  const s = new LogStream({ fs: f.fs });
  const want = Array.from({ length: 20 }, (_, i) => `{"n":${i},"t":"ğüşİ漢字"}\n`).join('');
  for (const l of want.split(/(?<=\n)/)) s.write(l);
  await until(() => !s.writing && s.buffered === 0);
  assert.equal(f.text(), want);
});

test('LogStream: flushSync writes the rest on exit but gives up after exitFlushMs when the reader never reads', () => {
  const f = fakeFs();
  f.state.stalled = true;
  let t = 0;
  const s = new LogStream({ maxBufferBytes: 100, exitFlushMs: 50, fs: f.fs, now: () => t });
  s.write('a\n'); // in flight, parked
  s.write('b\n');
  for (let i = 0; i < 20; i++) s.write(`${'z'.repeat(20)}\n`); // most are dropped
  f.state.syncEagain = Infinity;
  const fs = /** @type {any} */ (f.fs);
  const orig = fs.writeSync;
  fs.writeSync = (/** @type {number} */ fd, /** @type {Buffer} */ b) => { t += 20; return orig(fd, b); };
  const started = Date.now();
  s.flushSync();
  assert.ok(Date.now() - started < 1000, 'bounded: a stalled reader cannot hold the exit');
  assert.ok(s.buffered > 0, 'what could not be written is left behind');

  f.state.syncEagain = 0;
  s.flushSync();
  assert.equal(s.buffered, 0);
  assert.match(f.text(), /"dropped":\d+/, 'the drop count is written before exit');
});

test('requestOptions: the Fastify logger writes to the bounded process-wide LogStream', () => {
  const opts = /** @type {any} */ (requestOptions({ trustedProxies: [] }));
  assert.equal(opts.logger.stream, LogStream.stdout());
  assert.ok(opts.logger.stream instanceof LogStream);
  assert.equal(opts.logger.stream.maxBufferBytes, LogStream.DEFAULT_MAX_BUFFER_BYTES);
  assert.equal(requestOptions({ trustedProxies: [], logger: /** @type {any} */ ({ info() {} }) }).logger, undefined, 'a caller-supplied logger is kept as it is');
});

test('LogStream: a long backlog is written in pieces of at most WRITE_BYTES, never re-copied whole', async () => {
  const sizes = /** @type {number[]} */ ([]);
  const fs = /** @type {any} */ ({
    write(/** @type {number} */ _fd, /** @type {Buffer} */ _b, /** @type {number} */ _o, /** @type {number} */ len, /** @type {null} */ _p, /** @type {(e: null, n: number) => void} */ cb) { sizes.push(len); setImmediate(() => cb(null, Math.min(len, 4096))); },
    writeSync() { return 0; },
  });
  const s = new LogStream({ fs, maxBufferBytes: 1024 * 1024 });
  for (let i = 0; i < 5000; i++) s.write(`${'y'.repeat(199)}\n`);
  await until(() => !s.writing && s.buffered === 0);
  assert.ok(Math.max(...sizes) <= LogStream.WRITE_BYTES, `largest write ${Math.max(...sizes)}`);
  assert.equal(sizes.length > 200, true, 'partial writes continue from where the last one stopped');
});
