import log from '../log';

import { getMemoryUsageStats } from './memory';

const SHUTDOWN_TIMEOUT_MS = 5000;

export const initExitHandlers = (onShutdown: () => Promise<void>): void => {
  let shuttingDown = false;

  const shutdown = async (signal: NodeJS.Signals) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;

    try {
      log.info(
        {
          exit: true,
          mem: getMemoryUsageStats(),
          node: process.version,
          pid: process.pid,
          reason: signal,
          uptimeSec: process.uptime(),
        },
        'LOADMILL RELAY EXIT CONTEXT',
      );
    } catch (_) {
      // ignore
    }

    const deadline = setTimeout(() => {
      log.error({ signal, timeoutMs: SHUTDOWN_TIMEOUT_MS }, 'Shutdown timed out');
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);

    try {
      await onShutdown();
    } catch (error) {
      log.error({ error }, 'Shutdown failed');
      return process.exit(1);
    } finally {
      clearTimeout(deadline);
    }
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
};
