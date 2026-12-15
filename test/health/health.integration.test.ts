import { createClient } from 'redis';

import { checkHealth } from '../../src/health';
import { getRedisClient } from '../../src/redis/redis-client';

jest.mock('../../src/multi-instance', () => ({ isMultiInstance: () => true }));
jest.mock('../../src/redis/redis-client');

const mockGetRedisClient = getRedisClient as jest.MockedFunction<typeof getRedisClient>;

const runRedisIntegrationTests = process.env.RUN_REDIS_INTEGRATION_TESTS === 'true';
const describeRedisIntegration = runRedisIntegrationTests ? describe : describe.skip;

describeRedisIntegration('checkHealth (Redis integration)', () => {
  const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379';

  jest.setTimeout(20000);

  it('is healthy against a connected Redis', async () => {
    const redisClient = createClient({ url: redisUrl });
    await redisClient.connect();
    mockGetRedisClient.mockReturnValue(redisClient as never);
    try {
      await expect(checkHealth()).resolves.toEqual({ healthy: true, redis: 'ok' });
    } finally {
      await redisClient.disconnect();
    }
  });

  it('is unhealthy once the client is closed', async () => {
    const redisClient = createClient({ url: redisUrl });
    await redisClient.connect();
    await redisClient.disconnect();
    mockGetRedisClient.mockReturnValue(redisClient as never);

    await expect(checkHealth()).resolves.toEqual({
      healthy: false,
      reason: 'The client is closed',
      redis: 'unhealthy',
    });
  });

  it('is unhealthy while Redis is blocked and healthy again once it is released', async () => {
    const redisClient = createClient({ url: redisUrl });
    const blocker = createClient({ url: redisUrl });
    await Promise.all([redisClient.connect(), blocker.connect()]);
    mockGetRedisClient.mockReturnValue(redisClient as never);
    process.env.REDIS_HEALTH_CHECK_TIMEOUT_MS = '300';
    try {
      // Holds the Redis server busy so commands from the relay client get no reply in time.
      const blocking = blocker.sendCommand(['DEBUG', 'SLEEP', '1']);
      await new Promise((resolve) => setTimeout(resolve, 50));

      await expect(checkHealth()).resolves.toEqual({
        healthy: false,
        reason: 'Redis did not answer within 300ms',
        redis: 'unhealthy',
      });

      await blocking;
      await expect(checkHealth()).resolves.toEqual({ healthy: true, redis: 'ok' });
    } finally {
      delete process.env.REDIS_HEALTH_CHECK_TIMEOUT_MS;
      await Promise.all([redisClient.disconnect(), blocker.disconnect()]);
    }
  });
});
