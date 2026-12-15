import { SUBSCRIBER_EXPIRY_CHECK_INTERVAL_MS } from '../../src/kafka/subscribers/constants';
import { getMessagesFromRedis } from '../../src/kafka/subscribers/messages';
import { toSubscriberKey } from '../../src/kafka/subscribers/redis-keys';
import { RedisSubscribersManager } from '../../src/kafka/subscribers/redis-subscribers-manager';
import { ensureTopicConsumerRunning } from '../../src/kafka/subscribers/topic-consumers-manager';
import log from '../../src/log';
import {
  getRedisClient,
  getRedisSubscriberClient,
} from '../../src/redis/redis-client';

jest.mock('../../src/log', () => ({
  __esModule: true,
  default: { debug: jest.fn(), error: jest.fn(), info: jest.fn(), warn: jest.fn() },
}));
jest.mock('../../src/redis/redis-client');
jest.mock('../../src/multi-instance', () => ({ thisRelayInstanceId: 'test-instance' }));
jest.mock('../../src/kafka/subscribers/messages', () => ({
  ...jest.requireActual('../../src/kafka/subscribers/messages'),
  getMessagesFromRedis: jest.fn(),
}));
jest.mock('../../src/kafka/subscribers/topic-consumers-manager', () => ({
  ensureTopicConsumerRunning: jest.fn(),
}));
jest.mock('../../src/kafka/subscribers/redis-subscriber', () => {
  let idCounter = 0;

  class MockRedisSubscriber {
    consumer?: { disconnect: jest.Mock };
    id: string;
    instanceId: string;
    kafkaConfig: { brokers: string[]; connectionTimeout?: number; sasl?: unknown; ssl: boolean };
    timeOfSubscription: number;
    topic: string;
    subscribe = jest.fn().mockResolvedValue(undefined);

    constructor(
      { brokers, topic }: { brokers: string[]; topic: string },
      { connectionTimeout, sasl, ssl = false }: { connectionTimeout?: number; sasl?: unknown; ssl?: boolean },
      options?: {
        debugParams?: { instanceId: string };
        takeOverParams?: { id: string; timeOfSubscription: number };
      },
    ) {
      this.id = options?.takeOverParams?.id ?? `mock-subscriber-${idCounter++}`;
      this.instanceId = options?.debugParams?.instanceId ?? 'test-instance';
      this.kafkaConfig = { brokers, connectionTimeout, sasl, ssl };
      this.timeOfSubscription = options?.takeOverParams?.timeOfSubscription ?? Date.now();
      this.topic = topic;
    }
  }

  return { RedisSubscriber: MockRedisSubscriber };
});

const mockGetRedisClient = getRedisClient as jest.MockedFunction<typeof getRedisClient>;
const mockGetRedisSubscriberClient = getRedisSubscriberClient as jest.MockedFunction<typeof getRedisSubscriberClient>;
const mockGetMessagesFromRedis = getMessagesFromRedis as jest.MockedFunction<typeof getMessagesFromRedis>;
const mockEnsureTopicConsumerRunning = ensureTopicConsumerRunning as jest.MockedFunction<typeof ensureTopicConsumerRunning>;
const mockLog = log as jest.Mocked<typeof log>;

type MockRedis = {
  get: jest.Mock;
  keys: jest.Mock;
  multi: jest.Mock;
  publish: jest.Mock;
  set: jest.Mock;
  subscribe: jest.Mock;
};

const createRedisMocks = (): { redisClient: MockRedis; redisSubscriberClient: MockRedis } => {
  const redisClient: MockRedis = {
    get: jest.fn(),
    keys: jest.fn(),
    multi: jest.fn().mockReturnValue({
      del: jest.fn().mockReturnThis(),
      exec: jest.fn().mockResolvedValue([]),
    }),
    publish: jest.fn().mockResolvedValue(1),
    set: jest.fn().mockResolvedValue('OK'),
    subscribe: jest.fn(),
  };

  const redisSubscriberClient: MockRedis = {
    ...redisClient,
    subscribe: jest.fn().mockResolvedValue(undefined),
  };

  return { redisClient, redisSubscriberClient };
};

const takeOverSourceValue = JSON.stringify({
  id: 'sub-takeover',
  instanceId: 'from-instance',
  kafkaConfig: { brokers: ['kafka:9092'], connectionTimeout: undefined, sasl: undefined, ssl: false },
  timeOfSubscription: 1700000000000,
  topic: 'test-topic',
});

describe('RedisSubscribersManager', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
  });

  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  it('getMessages returns all messages for local subscribers', async () => {
    const { redisClient, redisSubscriberClient } = createRedisMocks();
    mockGetRedisClient.mockReturnValue(redisClient as never);
    mockGetRedisSubscriberClient.mockReturnValue(redisSubscriberClient as never);
    mockGetMessagesFromRedis.mockResolvedValue([
      { timestamp: '100', value: 'a' } as never,
      { timestamp: '200', value: 'b' } as never,
      { timestamp: '300', value: 'c' } as never,
    ]);
    const manager = new RedisSubscribersManager();
    const subscriber = await manager.add(
      { brokers: ['kafka:9092'], topic: 'test-topic' },
      { connectionTimeout: undefined, sasl: undefined, ssl: false },
    );

    const messages = await manager.getMessages(subscriber.id);

    expect(mockEnsureTopicConsumerRunning).toHaveBeenCalled();
    expect(messages.map(m => Number(m.timestamp))).toEqual([100, 200, 300]);
  });

  it('getMessages returns all messages for cross-instance subscribers', async () => {
    const { redisClient, redisSubscriberClient } = createRedisMocks();
    mockGetRedisClient.mockReturnValue(redisClient as never);
    mockGetRedisSubscriberClient.mockReturnValue(redisSubscriberClient as never);
    mockGetMessagesFromRedis.mockResolvedValue([
      { timestamp: '100', value: 'a' } as never,
      { timestamp: '200', value: 'b' } as never,
      { timestamp: '300', value: 'c' } as never,
    ]);
    const serializedSubscriber = JSON.stringify({
      id: 'sub-remote',
      instanceId: 'remote-instance',
      kafkaConfig: { brokers: ['kafka:9092'], connectionTimeout: undefined, sasl: undefined, ssl: false },
      timeOfSubscription: 1700000000000,
      topic: 'test-topic',
    });
    redisClient.keys.mockResolvedValue(['kafka-relay:remote-instance:subscribers:sub-remote']);
    redisClient.get.mockResolvedValueOnce(serializedSubscriber);
    const manager = new RedisSubscribersManager();

    const messages = await manager.getMessages('sub-remote');

    expect(mockEnsureTopicConsumerRunning).toHaveBeenCalled();
    expect(messages.map(m => Number(m.timestamp))).toEqual([100, 200, 300]);
  });

  it('logs and keeps running when Redis fails while deleting expired subscribers', async () => {
    const { redisClient, redisSubscriberClient } = createRedisMocks();
    const redisError = new Error('Socket closed unexpectedly');
    redisClient.keys.mockRejectedValue(redisError);
    mockGetRedisClient.mockReturnValue(redisClient as never);
    mockGetRedisSubscriberClient.mockReturnValue(redisSubscriberClient as never);
    new RedisSubscribersManager();

    await jest.advanceTimersByTimeAsync(SUBSCRIBER_EXPIRY_CHECK_INTERVAL_MS);

    expect(redisClient.keys).toHaveBeenCalledTimes(1);
    expect(mockLog.warn).toHaveBeenCalledWith({ error: redisError }, 'Deleting expired subscribers failed');

    redisClient.keys.mockResolvedValue([]);
    await jest.advanceTimersByTimeAsync(SUBSCRIBER_EXPIRY_CHECK_INTERVAL_MS);

    expect(redisClient.keys).toHaveBeenCalledTimes(2);
  });

  it('keeps a subscriber whose Redis delete failed on a delete announcement, so a retry can delete it', async () => {
    const { redisClient, redisSubscriberClient } = createRedisMocks();
    const redisError = new Error('Socket closed unexpectedly');
    const multiDel = jest.fn().mockReturnThis();
    const multiExec = jest.fn().mockRejectedValueOnce(redisError).mockResolvedValue([]);
    redisClient.multi.mockReturnValue({ del: multiDel, exec: multiExec });
    mockGetRedisClient.mockReturnValue(redisClient as never);
    mockGetRedisSubscriberClient.mockReturnValue(redisSubscriberClient as never);
    const manager = new RedisSubscribersManager();
    const subscriber = await manager.add(
      { brokers: ['kafka:9092'], topic: 'test-topic' },
      { connectionTimeout: undefined, sasl: undefined, ssl: false },
    );
    const onDeleteAnnouncement = redisSubscriberClient.subscribe.mock.calls[0][1] as (subscriberId: string) => Promise<void>;

    await expect(onDeleteAnnouncement(subscriber.id)).resolves.toBeUndefined();

    expect(mockLog.warn).toHaveBeenCalledWith(
      { error: redisError, subscriberId: subscriber.id },
      'Deleting local subscriber failed',
    );
    expect(manager.get(subscriber.id)).toBe(subscriber);

    // The retried unsubscribe publishes another delete announcement, and this instance still owns the subscriber.
    await expect(onDeleteAnnouncement(subscriber.id)).resolves.toBeUndefined();

    expect(multiDel).toHaveBeenCalledTimes(2);
    expect(multiDel).toHaveBeenLastCalledWith(toSubscriberKey(subscriber.id, 'test-instance'));
    expect(multiExec).toHaveBeenCalledTimes(2);
    await expect(multiExec.mock.results[1].value).resolves.toEqual([]);
    expect(manager.get(subscriber.id)).toBeUndefined();
  });

  it('does not keep a taken-over subscriber when Redis rejects its SET', async () => {
    const { redisClient, redisSubscriberClient } = createRedisMocks();
    const redisError = new Error('Socket closed unexpectedly');
    redisClient.set.mockRejectedValue(redisError);
    mockGetRedisClient.mockReturnValue(redisClient as never);
    mockGetRedisSubscriberClient.mockReturnValue(redisSubscriberClient as never);
    const sourceKey = toSubscriberKey('sub-takeover', 'from-instance');
    redisClient.keys.mockResolvedValue([sourceKey]);
    // The SET never reached Redis: only the source key holds a value.
    redisClient.get.mockImplementation(async (key: string) => (key === sourceKey ? takeOverSourceValue : null));
    const manager = new RedisSubscribersManager();

    await expect(manager.takeOverSubscribers('from-instance')).rejects.toThrow(redisError);

    expect(redisClient.get).toHaveBeenCalledWith(toSubscriberKey('sub-takeover', 'test-instance'));
    expect(manager.get('sub-takeover')).toBeUndefined();
  });

  it('takes over a subscriber when Redis stored the SET but its reply was lost, and unsubscribe then clears it', async () => {
    const { redisClient, redisSubscriberClient } = createRedisMocks();
    const redisError = new Error('Socket closed unexpectedly');
    const stored: Record<string, string> = {};
    // Redis applies the write, then the connection drops before the reply arrives.
    redisClient.set.mockImplementation(async (key: string, value: string) => {
      stored[key] = value;
      throw redisError;
    });
    const sourceKey = toSubscriberKey('sub-takeover', 'from-instance');
    redisClient.get.mockImplementation(async (key: string) => (key === sourceKey ? takeOverSourceValue : stored[key] ?? null));
    redisClient.keys.mockResolvedValue([sourceKey]);
    const multiDel = jest.fn().mockReturnThis();
    const multiExec = jest.fn().mockResolvedValue([]);
    redisClient.multi.mockReturnValue({ del: multiDel, exec: multiExec });
    mockGetRedisClient.mockReturnValue(redisClient as never);
    mockGetRedisSubscriberClient.mockReturnValue(redisSubscriberClient as never);
    const manager = new RedisSubscribersManager();

    await manager.takeOverSubscribers('from-instance');

    const destinationKey = toSubscriberKey('sub-takeover', 'test-instance');
    expect(stored[destinationKey]).toBeDefined();
    expect(manager.get('sub-takeover').subscribe).toHaveBeenCalledWith();
    expect(mockLog.warn).toHaveBeenCalledWith(
      { error: redisError, id: 'sub-takeover' },
      'Redis SET failed but the subscriber key is stored, continuing',
    );

    multiDel.mockClear();
    await manager.delete('sub-takeover');

    expect(multiDel).toHaveBeenCalledWith(destinationKey);
    expect(manager.get('sub-takeover')).toBeUndefined();
  });

  it('removes the last local subscriber once Redis has no key for it, after a delete whose reply was lost', async () => {
    const { redisClient, redisSubscriberClient } = createRedisMocks();
    // The DEL reaches Redis, but the EXEC reply is lost, so the local entry stays.
    redisClient.multi.mockReturnValue({
      del: jest.fn().mockReturnThis(),
      exec: jest.fn().mockRejectedValue(new Error('Socket closed unexpectedly')),
    });
    mockGetRedisClient.mockReturnValue(redisClient as never);
    mockGetRedisSubscriberClient.mockReturnValue(redisSubscriberClient as never);
    const manager = new RedisSubscribersManager();
    const subscriber = await manager.add(
      { brokers: ['kafka:9092'], topic: 'test-topic' },
      { connectionTimeout: undefined, sasl: undefined, ssl: false },
    );
    const onDeleteAnnouncement = redisSubscriberClient.subscribe.mock.calls[0][1] as (subscriberId: string) => Promise<void>;
    await onDeleteAnnouncement(subscriber.id);
    expect(manager.get(subscriber.id)).toBe(subscriber);

    redisClient.keys.mockResolvedValue([]);
    await jest.advanceTimersByTimeAsync(SUBSCRIBER_EXPIRY_CHECK_INTERVAL_MS);

    expect(manager.get(subscriber.id)).toBeUndefined();
  });

  it('keeps a subscriber added while the expired-subscriber lookup is in flight', async () => {
    const { redisClient, redisSubscriberClient } = createRedisMocks();
    mockGetRedisClient.mockReturnValue(redisClient as never);
    mockGetRedisSubscriberClient.mockReturnValue(redisSubscriberClient as never);
    const manager = new RedisSubscribersManager();
    const params = { brokers: ['kafka:9092'], topic: 'test-topic' };
    const options = { connectionTimeout: undefined, sasl: undefined, ssl: false };
    const expired = await manager.add(params, options);
    let resolveKeys: (keys: string[]) => void = () => undefined;
    redisClient.keys.mockReturnValueOnce(new Promise<string[]>((resolve) => {
      resolveKeys = resolve;
    }));
    await jest.advanceTimersByTimeAsync(SUBSCRIBER_EXPIRY_CHECK_INTERVAL_MS);
    expect(redisClient.keys).toHaveBeenCalledTimes(1);

    const addedDuringLookup = await manager.add(params, options);
    resolveKeys([]);
    await jest.advanceTimersByTimeAsync(1);

    expect(manager.get(expired.id)).toBeUndefined();
    expect(manager.get(addedDuringLookup.id)).toBe(addedDuringLookup);
  });

  it('takeOverSubscribers calls subscribe on each taken-over subscriber', async () => {
    const { redisClient, redisSubscriberClient } = createRedisMocks();
    const multiDel = jest.fn().mockReturnThis();
    const multiExec = jest.fn().mockResolvedValue([]);
    redisClient.multi.mockReturnValue({ del: multiDel, exec: multiExec });
    mockGetRedisClient.mockReturnValue(redisClient as never);
    mockGetRedisSubscriberClient.mockReturnValue(redisSubscriberClient as never);
    const serializedSubscriber = JSON.stringify({
      id: 'sub-takeover',
      instanceId: 'from-instance',
      kafkaConfig: { brokers: ['kafka:9092'], connectionTimeout: undefined, sasl: undefined, ssl: false },
      timeOfSubscription: 1700000000000,
      topic: 'test-topic',
    });
    redisClient.keys.mockResolvedValue(['kafka-relay:from-instance:subscribers:sub-takeover']);
    redisClient.get.mockResolvedValue(serializedSubscriber);
    const manager = new RedisSubscribersManager();

    await manager.takeOverSubscribers('from-instance');

    const localSubscriber = manager.get('sub-takeover');
    expect(localSubscriber.subscribe).toHaveBeenCalledWith();
  });
});
