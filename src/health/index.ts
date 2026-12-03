import { randomUUID } from 'crypto';

import log from '../log';
import { isMultiInstance } from '../multi-instance';
import { getRedisClient } from '../redis/redis-client';

export const DEFAULT_REDIS_HEALTH_CHECK_TIMEOUT_MS = 2000;

export const getRedisHealthCheckTimeoutMs = (): number => {
  const configured = Number(process.env.REDIS_HEALTH_CHECK_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_REDIS_HEALTH_CHECK_TIMEOUT_MS;
};

export type HealthReport = {
  healthy: boolean;
  reason?: string;
  redis: 'ok' | 'not-used' | 'unhealthy';
};

// Checks that the shared Redis client still completes commands. The relay can stay up with a Redis
// client that is connected but whose commands never resolve (for example after a dropped
// connection), and then every Redis-backed request hangs while the process keeps answering `/`.
// Echoing a random value proves a full round trip on that same client: it fails when the reply never
// arrives within the deadline and when a reply arrives that belongs to a different command.
export const checkHealth = async (): Promise<HealthReport> => {
  if (!isMultiInstance()) {
    return { healthy: true, redis: 'not-used' };
  }

  const timeoutMs = getRedisHealthCheckTimeoutMs();
  const nonce = randomUUID();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Redis did not answer within ${timeoutMs}ms`)), timeoutMs);
  });

  try {
    const reply = await Promise.race([getRedisClient().echo(nonce), timeout]);
    if (reply !== nonce) {
      return unhealthy('Redis answered with a reply that does not match the health check command');
    }
    return { healthy: true, redis: 'ok' };
  } catch (error) {
    return unhealthy(error instanceof Error ? error.message : String(error));
  } finally {
    clearTimeout(timer);
  }
};

const unhealthy = (reason: string): HealthReport => {
  log.warn({ reason }, 'Health check failed: Redis client is not completing commands');
  return { healthy: false, reason, redis: 'unhealthy' };
};
