import 'dotenv/config';

import { initCrashLog } from './diagnostics/crash-log';
import { initExitHandlers } from './diagnostics/exit-log';
import { initPeriodicDiagnosticsLogger } from './diagnostics/periodic-diagnostics';
import { handleKafkaRegistryEnvVars } from './kafka/schema-registry';
import log from './log';
import {
  initializeMultiInstance,
  isMultiInstance,
  onShutdown,
} from './multi-instance';
import { app } from './router';

const HTTP_DRAIN_TIMEOUT_MS = 3000;

log.info('Starting Kafka Relay App');

initCrashLog();
initPeriodicDiagnosticsLogger();

const multiInstance = isMultiInstance();
log.info(multiInstance ? 'This Relay supports multi-instance mode' : 'This Relay runs in single instance mode');
const multiInstanceReady = multiInstance ? initializeMultiInstance() : undefined;

initExitHandlers(async () => {
  // Long-running /consume requests must leave time for the Redis handover.
  const forceClose = setTimeout(() => app.server.closeAllConnections(), HTTP_DRAIN_TIMEOUT_MS);
  await app.close().finally(() => clearTimeout(forceClose));

  if (multiInstanceReady) {
    await multiInstanceReady;
    await onShutdown();
  }
});

void handleKafkaRegistryEnvVars();
