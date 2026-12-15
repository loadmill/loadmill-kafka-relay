import { takeOverSubscribers } from '../../src/kafka/subscribers';
import log from '../../src/log';
import { subscribeToShutdownAnnouncement } from '../../src/multi-instance/instance-manager';
import { getRedisSubscriberClient } from '../../src/redis/redis-client';

jest.mock('../../src/kafka/subscribers', () => ({
  takeOverSubscribers: jest.fn(),
}));
jest.mock('../../src/log', () => ({
  __esModule: true,
  default: { debug: jest.fn(), error: jest.fn(), info: jest.fn(), warn: jest.fn() },
}));
jest.mock('../../src/multi-instance/relay-instance-id', () => ({
  thisRelayInstanceId: 'this-instance',
}));
jest.mock('../../src/redis/redis-client');

const mockTakeOverSubscribers = takeOverSubscribers as jest.MockedFunction<typeof takeOverSubscribers>;
const mockGetRedisSubscriberClient = getRedisSubscriberClient as jest.MockedFunction<typeof getRedisSubscriberClient>;
const mockLog = log as jest.Mocked<typeof log>;

describe('shutdown announcement', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('logs and keeps running when taking over subscribers fails', async () => {
    const subscribe = jest.fn().mockResolvedValue(undefined);
    mockGetRedisSubscriberClient.mockReturnValue({ subscribe } as never);
    const redisError = new Error('Socket closed unexpectedly');
    mockTakeOverSubscribers.mockRejectedValue(redisError);

    await subscribeToShutdownAnnouncement();
    const onShutdownAnnouncement = subscribe.mock.calls[0][1] as (message: string) => Promise<void>;

    await expect(onShutdownAnnouncement(JSON.stringify({ from: 'other-instance', to: 'this-instance' }))).resolves.toBeUndefined();

    expect(mockTakeOverSubscribers).toHaveBeenCalledWith('other-instance');
    expect(mockLog.error).toHaveBeenCalledWith(
      { error: redisError, from: 'other-instance', to: 'this-instance' },
      'Taking over subscribers failed',
    );
  });

  it('ignores an announcement meant for another instance', async () => {
    const subscribe = jest.fn().mockResolvedValue(undefined);
    mockGetRedisSubscriberClient.mockReturnValue({ subscribe } as never);

    await subscribeToShutdownAnnouncement();
    const onShutdownAnnouncement = subscribe.mock.calls[0][1] as (message: string) => Promise<void>;
    await onShutdownAnnouncement(JSON.stringify({ from: 'other-instance', to: 'third-instance' }));

    expect(mockTakeOverSubscribers).not.toHaveBeenCalled();
  });
});
