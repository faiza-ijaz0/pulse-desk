import type { Server } from 'node:http';
import type { Logger } from './logger.ts';

export type ShutdownOptions = {
  server: Server;
  logger: Logger;
  /** How long in-flight requests get before their sockets are force-closed. */
  timeoutMs: number;
  /**
   * Called synchronously as shutdown begins, before the HTTP drain: background jobs set their
   * stop flag here, so no new tick, claim, batch or ticket starts while requests drain.
   */
  onShutdownStart?: () => void;
  /**
   * Runs in parallel with the HTTP drain (stopping background jobs within their own budget).
   * Must not reject; a rejection is logged and counted as a failed shutdown.
   */
  stopBackground?: () => Promise<void>;
  /** Additional resources to release once HTTP and background work stopped (DB pools…). */
  onClose?: () => Promise<void>;
  /**
   * Hard-exit backstop: exit(1) after this long whatever is still pending (a hung disconnect,
   * a job that never returns). Defaults to timeoutMs + 5000. The platform may kill the process
   * sooner (Railway's grace period, docs/deployment.md); this only bounds our own waiting.
   */
  hardExitAfterMs?: number;
  exit?: (code: number) => void;
};

/** The default hard-exit backstop: the shutdown timeout plus five seconds. */
export const HARD_EXIT_GRACE_MS = 5_000;

/** Time kept back from the shutdown timeout for closing the database pool after jobs stop. */
const DISCONNECT_RESERVE_MS = 2_000;

/**
 * How long background jobs may take to stop during shutdown: the shutdown timeout minus a
 * reserve for disconnecting (8 s of the default 10 s); half the timeout when it is shorter.
 */
export function jobStopBudgetMs(shutdownTimeoutMs: number): number {
  return shutdownTimeoutMs > 2 * DISCONNECT_RESERVE_MS
    ? shutdownTimeoutMs - DISCONNECT_RESERVE_MS
    : Math.floor(shutdownTimeoutMs / 2);
}

/**
 * Returns an idempotent shutdown routine:
 *  1. tell background jobs to stop starting work (`onShutdownStart`, synchronous);
 *  2. stop accepting new connections and close idle keep-alive sockets, while background jobs
 *     finish their current unit of work (`stopBackground`), in parallel;
 *  3. force-close remaining sockets if `timeoutMs` passes;
 *  4. release other resources (`onClose`), then exit with 0 (clean) or 1 (forced / failed);
 *  5. whatever happens, exit(1) at the hard-exit backstop.
 */
export function createShutdown({
  server,
  logger,
  timeoutMs,
  onShutdownStart,
  stopBackground,
  onClose,
  hardExitAfterMs = timeoutMs + HARD_EXIT_GRACE_MS,
  exit = (code) => process.exit(code),
}: ShutdownOptions) {
  let shuttingDown: Promise<void> | undefined;
  let exited = false;
  const exitOnce = (code: number) => {
    if (exited) return;
    exited = true;
    exit(code);
  };

  return function shutdown(reason: string, exitCode = 0): Promise<void> {
    if (shuttingDown) return shuttingDown;
    logger.info({ reason, timeoutMs }, 'Shutting down');

    // First and synchronously: nothing may start new background work from here on.
    try {
      onShutdownStart?.();
    } catch (error) {
      logger.error({ err: error }, 'Error while stopping background work');
    }

    const backstop = setTimeout(() => {
      logger.fatal({ hardExitAfterMs }, 'Shutdown backstop reached; exiting');
      logger.flush();
      exitOnce(1);
    }, hardExitAfterMs);
    backstop.unref();

    shuttingDown = (async () => {
      let code = exitCode;
      const forceTimer = setTimeout(() => {
        logger.warn('Shutdown deadline reached; closing remaining connections');
        code = 1;
        server.closeAllConnections();
      }, timeoutMs);
      forceTimer.unref();

      try {
        const drainHttp = new Promise<void>((resolve, reject) => {
          server.close((error) => {
            if (error) reject(error);
            else resolve();
          });
          server.closeIdleConnections();
        });
        const [http, background] = await Promise.allSettled([
          drainHttp,
          stopBackground?.() ?? Promise.resolve(),
        ]);
        if (http.status === 'rejected') throw http.reason;
        if (background.status === 'rejected') {
          code = 1;
          logger.error({ err: background.reason }, 'Error while stopping background work');
        }
        await onClose?.();
        logger.info('Shutdown complete');
      } catch (error) {
        code = 1;
        logger.error({ err: error }, 'Error during shutdown');
      } finally {
        clearTimeout(forceTimer);
        clearTimeout(backstop);
        logger.flush();
        exitOnce(code);
      }
    })();

    return shuttingDown;
  };
}

/** Wires OS signals and fatal process errors to the shutdown routine. */
export function registerProcessHandlers(
  shutdown: (reason: string, exitCode?: number) => Promise<void>,
  logger: Logger,
) {
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => void shutdown(signal));
  }
  process.on('unhandledRejection', (reason) => {
    logger.fatal({ err: reason }, 'Unhandled promise rejection');
    void shutdown('unhandledRejection', 1);
  });
  process.on('uncaughtException', (error) => {
    logger.fatal({ err: error }, 'Uncaught exception');
    void shutdown('uncaughtException', 1);
  });
}
