/**
 * Graceful shutdown, the same in every service's `application.js`: SIGTERM/SIGINT trigger an
 * ordered sequence of steps under a force-exit timer and exit 0; `unhandledRejection` runs the same
 * steps but exits 1, since the process failed (a rejection that arrives while a shutdown is already
 * running exits 1 at once rather than being swallowed by the re-entrancy guard); `uncaughtException`
 * exits 1 immediately (no cleanup — the process state is already suspect). `forceExitMs` and the
 * `steps` array are supplied by the caller: `forceExitMs` is derived from the longest in-flight
 * operation plus the audit drain budget (see the core README, "Shutdown order"), and PM2's
 * `kill_timeout` must exceed it, or PM2 kills the process before the steps finish.
 */
export class Lifecycle {
  /**
   * @param {object} o
   * @param {number} o.forceExitMs
   * @param {(() => (void|Promise<void>))[]} o.steps Run in order, each awaited; any throw aborts
   *   the remaining steps and is treated as a failed shutdown (exit 1).
   * @param {{ info: (o: object|string, m?: string) => void, error: (o: object|string, m?: string) => void, fatal: (o: object|string, m?: string) => void }} o.log
   * @returns {{ shutdown: (reason: string, o?: { exitCode?: number }) => Promise<void> }}
   */
  static install({ forceExitMs, steps, log }) {
    let shuttingDown = false;

    /** @param {string} reason @param {{ exitCode?: number }} [o] */
    async function shutdown(reason, { exitCode = 0 } = {}) {
      if (shuttingDown) {
        if (exitCode !== 0) { log.error({ reason }, 'failure during shutdown, exiting'); process.exit(exitCode); }
        return;
      }
      shuttingDown = true;
      log.info({ reason }, 'shutting down');
      const forceExit = setTimeout(() => {
        log.error('shutdown timed out, exiting');
        process.exit(1);
      }, forceExitMs).unref();
      try {
        for (const step of steps) await step();
        clearTimeout(forceExit);
        log.info('shutdown complete');
        process.exit(exitCode);
      } catch (err) {
        log.error({ err }, 'shutdown failed');
        process.exit(1);
      }
    }

    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('unhandledRejection', (reason) => {
      log.fatal({ err: reason }, 'unhandled rejection');
      shutdown('unhandledRejection', { exitCode: 1 });
    });
    process.on('uncaughtException', (err) => {
      log.fatal({ err }, 'uncaught exception');
      process.exit(1);
    });

    return { shutdown };
  }
}
