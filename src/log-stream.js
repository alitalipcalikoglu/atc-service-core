import { write as fsWrite, writeSync as fsWriteSync } from 'node:fs';

/**
 * The destination every service's Fastify (pino) logger writes to: standard output with a bounded
 * in-memory buffer. pino's own default destination buffers without a limit, so a log reader that
 * falls behind (PM2's daemon under a few thousand requests a second) made every unread line stay in
 * the heap: memory grew until PM2's `max_memory_restart` fired, and the exit-time flush of that
 * backlog then blocked the process past its force-exit timer until PM2 killed it. Here a line that
 * would push the buffer past `maxBufferBytes` is dropped and counted; once the buffer drains, one
 * `warn` line reports how many were lost. `flushSync()` (run on process exit) writes what is left
 * but gives up after `exitFlushMs`, so a stalled reader can never hold the exit.
 */
export class LogStream {
  static DEFAULT_MAX_BUFFER_BYTES = 4 * 1024 * 1024;
  static DEFAULT_EXIT_FLUSH_MS = 2_000;
  static RETRY_MS = 10;
  /** Largest single write: what a pipe takes at once, give or take. */
  static WRITE_BYTES = 64 * 1024;
  /** @type {LogStream|null} */
  static #stdout = null;

  /**
   * @param {object} [o]
   * @param {number} [o.fd] File descriptor to write to (1 = standard output).
   * @param {number} [o.maxBufferBytes] Bytes held while the reader is behind; lines beyond are dropped.
   * @param {number} [o.exitFlushMs] Longest time `flushSync()` keeps trying.
   * @param {{ write: typeof fsWrite, writeSync: typeof fsWriteSync }} [o.fs] For tests.
   * @param {() => number} [o.now]
   */
  constructor({ fd = 1, maxBufferBytes = LogStream.DEFAULT_MAX_BUFFER_BYTES, exitFlushMs = LogStream.DEFAULT_EXIT_FLUSH_MS, fs = { write: fsWrite, writeSync: fsWriteSync }, now = Date.now } = {}) {
    this.fd = fd;
    this.maxBufferBytes = maxBufferBytes;
    this.exitFlushMs = exitFlushMs;
    this.fs = fs;
    this.now = now;
    /** @type {Buffer[]} */
    this.chunks = [];
    /** Bytes in `chunks`. */
    this.buffered = 0;
    /** Lines dropped since the last report. */
    this.dropped = 0;
    /** Lines dropped since the stream was created. */
    this.droppedTotal = 0;
    this.writing = false;
  }

  /** The process-wide standard-output stream, flushed (bounded) on exit. Created on first use. */
  static stdout() {
    if (!LogStream.#stdout) {
      const s = new LogStream();
      process.once('exit', () => s.flushSync());
      LogStream.#stdout = s;
    }
    return LogStream.#stdout;
  }

  /**
   * pino calls this with one serialized line. Always accepts (returns true): a full buffer drops
   * the line instead of pushing back on the request that logged it.
   * @param {string} line
   */
  write(line) {
    const buf = Buffer.from(line, 'utf8');
    if (this.buffered + buf.length > this.maxBufferBytes) {
      this.dropped++;
      this.droppedTotal++;
      return true;
    }
    this.chunks.push(buf);
    this.buffered += buf.length;
    if (!this.writing) this.#pump();
    return true;
  }

  /** Write the buffer one chunk group at a time; EAGAIN (non-blocking pipe full) retries shortly. */
  #pump() {
    if (this.chunks.length === 0) {
      this.writing = false;
      if (this.dropped > 0) this.#reportDrops();
      return;
    }
    this.writing = true;
    // Coalesce the head of the buffer into one write of at most WRITE_BYTES, never the whole backlog:
    // re-copying megabytes for every partial write to a slow pipe would burn the CPU the requests need.
    let n = 1;
    let size = this.chunks[0].length;
    while (n < this.chunks.length && size + this.chunks[n].length <= LogStream.WRITE_BYTES) size += this.chunks[n++].length;
    if (n > 1) this.chunks.splice(0, n, Buffer.concat(this.chunks.slice(0, n), size));
    const data = this.chunks[0];
    this.fs.write(this.fd, data, 0, data.length, null, (err, written) => {
      if (err) {
        const code = /** @type {NodeJS.ErrnoException} */ (err).code;
        if (code === 'EAGAIN' || code === 'EBUSY') { setTimeout(() => this.#pump(), LogStream.RETRY_MS).unref(); return; }
        // A closed or broken output (EPIPE, EBADF): nothing can be logged any more; drop what is held.
        this.chunks = [];
        this.buffered = 0;
        this.writing = false;
        return;
      }
      this.#consume(written);
      this.#pump();
    });
  }

  /** @param {number} n Bytes the system accepted from the head of the buffer. */
  #consume(n) {
    const head = this.chunks[0];
    this.chunks[0] = head.subarray(n);
    if (this.chunks[0].length === 0) this.chunks.shift();
    this.buffered -= n;
  }

  #reportDrops() {
    const line = `${JSON.stringify({ level: 40, time: this.now(), dropped: this.dropped, msg: 'log lines dropped: the log reader fell behind' })}\n`;
    this.dropped = 0;
    this.write(line);
  }

  /**
   * Write what is buffered, synchronously, giving up after `exitFlushMs` (a reader that does not
   * read cannot hold the process). Called on process exit; also safe to call any time.
   */
  flushSync() {
    if (this.dropped > 0) {
      const note = Buffer.from(`${JSON.stringify({ level: 40, time: this.now(), dropped: this.dropped, msg: 'log lines dropped: the log reader fell behind' })}\n`, 'utf8');
      this.dropped = 0;
      this.chunks.push(note);
      this.buffered += note.length;
    }
    const deadline = this.now() + this.exitFlushMs;
    const pause = new Int32Array(new SharedArrayBuffer(4));
    while (this.chunks.length > 0) {
      try {
        this.#consume(this.fs.writeSync(this.fd, this.chunks[0]));
      } catch (err) {
        const code = /** @type {NodeJS.ErrnoException} */ (err).code;
        if ((code !== 'EAGAIN' && code !== 'EBUSY') || this.now() >= deadline) break;
        Atomics.wait(pause, 0, 0, LogStream.RETRY_MS);
      }
    }
  }
}
