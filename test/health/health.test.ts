import { checkHealth, DEFAULT_REDIS_HEALTH_CHECK_TIMEOUT_MS, getRedisHealthCheckTimeoutMs } from '../../src/health';
import { isMultiInstance } from '../../src/multi-instance';
import { getRedisClient } from '../../src/redis/redis-client';

jest.mock('../../src/multi-instance', () => ({ isMultiInstance: jest.fn() }));
jest.mock('../../src/redis/redis-client');

const mockIsMultiInstance = isMultiInstance as jest.MockedFunction<typeof isMultiInstance>;
const mockGetRedisClient = getRedisClient as jest.MockedFunction<typeof getRedisClient>;

const withEcho = (echo: jest.Mock) => mockGetRedisClient.mockReturnValue({ echo } as never);

describe('checkHealth', () => {
  const originalTimeout = process.env.REDIS_HEALTH_CHECK_TIMEOUT_MS;

  beforeEach(() => {
    jest.clearAllMocks();
    mockIsMultiInstance.mockReturnValue(true);
    delete process.env.REDIS_HEALTH_CHECK_TIMEOUT_MS;
  });

  afterEach(() => {
    jest.useRealTimers();
    if (originalTimeout === undefined) {
      delete process.env.REDIS_HEALTH_CHECK_TIMEOUT_MS;
    } else {
      process.env.REDIS_HEALTH_CHECK_TIMEOUT_MS = originalTimeout;
    }
  });

  it('is healthy without touching Redis in single-instance mode', async () => {
    mockIsMultiInstance.mockReturnValue(false);

    await expect(checkHealth()).resolves.toEqual({ healthy: true, redis: 'not-used' });
    expect(mockGetRedisClient).not.toHaveBeenCalled();
  });

  it('is healthy when Redis echoes the health check value back', async () => {
    const echo = jest.fn((value: string) => Promise.resolve(value));
    withEcho(echo);

    await expect(checkHealth()).resolves.toEqual({ healthy: true, redis: 'ok' });
    expect(echo).toHaveBeenCalledTimes(1);
    expect(echo.mock.calls[0][0]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('sends a different value on every check', async () => {
    const echo = jest.fn((value: string) => Promise.resolve(value));
    withEcho(echo);

    await checkHealth();
    await checkHealth();

    expect(echo.mock.calls[0][0]).not.toEqual(echo.mock.calls[1][0]);
  });

  it('is unhealthy when the reply belongs to a different command', async () => {
    withEcho(jest.fn().mockResolvedValue('OK'));

    await expect(checkHealth()).resolves.toEqual({
      healthy: false,
      reason: 'Redis answered with a reply that does not match the health check command',
      redis: 'unhealthy',
    });
  });

  it('is unhealthy when the command fails', async () => {
    withEcho(jest.fn().mockRejectedValue(new Error('The client is closed')));

    await expect(checkHealth()).resolves.toEqual({
      healthy: false,
      reason: 'The client is closed',
      redis: 'unhealthy',
    });
  });

  it('is unhealthy when the command never completes', async () => {
    jest.useFakeTimers();
    process.env.REDIS_HEALTH_CHECK_TIMEOUT_MS = '500';
    withEcho(jest.fn(() => new Promise(() => undefined)));

    const checking = checkHealth();
    await jest.advanceTimersByTimeAsync(500);

    await expect(checking).resolves.toEqual({
      healthy: false,
      reason: 'Redis did not answer within 500ms',
      redis: 'unhealthy',
    });
  });

  it('clears its deadline timer once Redis answers', async () => {
    jest.useFakeTimers();
    withEcho(jest.fn((value: string) => Promise.resolve(value)));

    await checkHealth();

    expect(jest.getTimerCount()).toBe(0);
  });
});

describe('getRedisHealthCheckTimeoutMs', () => {
  const originalTimeout = process.env.REDIS_HEALTH_CHECK_TIMEOUT_MS;

  afterEach(() => {
    if (originalTimeout === undefined) {
      delete process.env.REDIS_HEALTH_CHECK_TIMEOUT_MS;
    } else {
      process.env.REDIS_HEALTH_CHECK_TIMEOUT_MS = originalTimeout;
    }
  });

  it.each([
    [undefined, DEFAULT_REDIS_HEALTH_CHECK_TIMEOUT_MS],
    ['', DEFAULT_REDIS_HEALTH_CHECK_TIMEOUT_MS],
    ['abc', DEFAULT_REDIS_HEALTH_CHECK_TIMEOUT_MS],
    ['0', DEFAULT_REDIS_HEALTH_CHECK_TIMEOUT_MS],
    ['-5', DEFAULT_REDIS_HEALTH_CHECK_TIMEOUT_MS],
    ['750', 750],
  ])('reads %p as %p', (configured, expected) => {
    if (configured === undefined) {
      delete process.env.REDIS_HEALTH_CHECK_TIMEOUT_MS;
    } else {
      process.env.REDIS_HEALTH_CHECK_TIMEOUT_MS = configured;
    }

    expect(getRedisHealthCheckTimeoutMs()).toBe(expected);
  });
});
