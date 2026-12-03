import {
  TOPIC_CONSUMER_ASSIGNMENT_POLL_INTERVAL_MS,
  TOPIC_CONSUMER_ASSIGNMENT_TIMEOUT_MS,
} from '../../src/kafka/subscribers/constants';
import { RedisSubscriber, RESET_WATERMARKS_IF_LEADER_SCRIPT } from '../../src/kafka/subscribers/redis-subscriber';
import { appendTopicMessageWithDedupe } from '../../src/kafka/subscribers/redis-topic-dedupe';
import { ensureTopicConsumerRunning } from '../../src/kafka/subscribers/topic-consumers-manager';
import { getRedisClient } from '../../src/redis/redis-client';

jest.mock('../../src/redis/redis-client');
jest.mock('../../src/multi-instance', () => ({ thisRelayInstanceId: 'test-instance' }));
jest.mock('../../src/kafka/subscribers/topic-consumers-manager', () => ({
  ensureTopicConsumerRunning: jest.fn(),
}));
jest.mock('../../src/kafka/schema-registry', () => ({ decode: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../src/kafka/subscribers/redis-topic-dedupe', () => ({
  appendTopicMessageWithDedupe: jest.fn().mockResolvedValue('inserted'),
}));

const mockGetRedisClient = getRedisClient as jest.MockedFunction<typeof getRedisClient>;
const mockEnsureTopicConsumerRunning = ensureTopicConsumerRunning as jest.MockedFunction<typeof ensureTopicConsumerRunning>;
const mockAppendTopicMessageWithDedupe = appendTopicMessageWithDedupe as jest.MockedFunction<
  typeof appendTopicMessageWithDedupe
>;

describe('RedisSubscriber.addMessage fencing', () => {
  const subscribeParams = { brokers: ['kafka:9092'], topic: 'test-topic' };
  const ownershipToken = 'test-instance:1';
  const payload = (offset: string) => ({
    heartbeat: jest.fn(),
    message: {
      attributes: 0,
      headers: {},
      key: null,
      offset,
      timestamp: '1700000000000',
      value: Buffer.from('{"a":1}'),
    },
    partition: 0,
    pause: jest.fn(),
    topic: 'test-topic',
  });

  beforeEach(() => {
    mockAppendTopicMessageWithDedupe.mockClear();
    mockGetRedisClient.mockReturnValue({} as never);
  });

  it('stores messages while the topic consumer is not fenced', async () => {
    const subscriber = new RedisSubscriber(subscribeParams, {}, { asTopicConsumer: true, ownershipToken });

    await subscriber.addMessage(payload('1') as never);

    expect(mockAppendTopicMessageWithDedupe).toHaveBeenCalledTimes(1);
    expect(mockAppendTopicMessageWithDedupe).toHaveBeenCalledWith(expect.objectContaining({
      leaderKey: 'kafka-relay:topics:v3:test-topic:leader',
      offset: '1',
      ownershipToken,
    }));
    expect(subscriber.isFenced()).toBe(false);
  });

  it('accepts a write the leadership check rejects without throwing', async () => {
    mockAppendTopicMessageWithDedupe.mockResolvedValueOnce('not-leader');
    const subscriber = new RedisSubscriber(subscribeParams, {}, { asTopicConsumer: true, ownershipToken });

    await expect(subscriber.addMessage(payload('4') as never)).resolves.toBeUndefined();
  });

  it('never writes from a subscriber that has no ownership token', async () => {
    const subscriber = new RedisSubscriber(subscribeParams, {}, { asTopicConsumer: true });

    await subscriber.addMessage(payload('5') as never);

    expect(mockAppendTopicMessageWithDedupe).not.toHaveBeenCalled();
  });

  it('drops messages delivered after the topic consumer was fenced', async () => {
    const subscriber = new RedisSubscriber(subscribeParams, {}, { asTopicConsumer: true, ownershipToken });

    subscriber.fence();
    await subscriber.addMessage(payload('2') as never);

    expect(subscriber.isFenced()).toBe(true);
    expect(mockAppendTopicMessageWithDedupe).not.toHaveBeenCalled();
  });

  it('drops a message whose decoding was in flight when the consumer was fenced', async () => {
    const subscriber = new RedisSubscriber(subscribeParams, {}, { asTopicConsumer: true, ownershipToken });

    const adding = subscriber.addMessage(payload('3') as never);
    subscriber.fence();
    await adding;

    expect(mockAppendTopicMessageWithDedupe).not.toHaveBeenCalled();
  });
});

describe('RedisSubscriber.reseekToLatestMessages', () => {
  const subscribeParams = { brokers: ['kafka:9092'], topic: 'test-topic' };
  const watermarkKey = 'kafka-relay:topics:v3:test-topic:partition-offset-watermarks';

  const makeConsumer = () => ({ seek: jest.fn() });

  const makeKafka = (partitions: { high: string; low: string; offset: string; partition: number }[]) => {
    const admin = {
      connect: jest.fn().mockResolvedValue(undefined),
      disconnect: jest.fn().mockResolvedValue(undefined),
      fetchTopicOffsets: jest.fn().mockResolvedValue(partitions),
    };
    return { _admin: admin, admin: jest.fn().mockReturnValue(admin) };
  };

  const leaderKey = 'kafka-relay:topics:v3:test-topic:leader';
  const ownershipToken = 'test-instance:1';

  const makeRedisClient = (resetResult = 1) => ({ eval: jest.fn().mockResolvedValue(resetResult) });

  const createSubscriber = (redisClient: ReturnType<typeof makeRedisClient>) => {
    mockGetRedisClient.mockReturnValue(redisClient as never);
    return new RedisSubscriber(subscribeParams, {}, { ownershipToken });
  };

  it('throws when consumer is not initialized', async () => {
    const subscriber = createSubscriber(makeRedisClient());
    await expect(subscriber.reseekToLatestMessages()).rejects.toThrow(
      'Kafka consumer is not initialized',
    );
  });

  it('throws when kafka is not initialized', async () => {
    const subscriber = createSubscriber(makeRedisClient());
    subscriber.consumer = makeConsumer() as never;
    await expect(subscriber.reseekToLatestMessages()).rejects.toThrow(
      'Kafka consumer is not initialized',
    );
  });

  it('resets the watermark key, checked against leadership, before seeking any partition', async () => {
    const callOrder: string[] = [];
    const redisClient = {
      eval: jest.fn().mockImplementation(() => {
        callOrder.push('reset');
        return Promise.resolve(1);
      }),
    };
    const consumer = {
      seek: jest.fn().mockImplementation(() => {
        callOrder.push('seek');
      }),
    };
    const { admin: kafkaAdmin } = makeKafka([{ high: '5', low: '0', offset: '0', partition: 0 }]);

    const subscriber = createSubscriber(redisClient as never);
    subscriber.consumer = consumer as never;
    subscriber.kafka = { admin: kafkaAdmin } as never;

    await subscriber.reseekToLatestMessages();

    expect(callOrder[0]).toBe('reset');
    expect(callOrder).toContain('seek');
    expect(redisClient.eval).toHaveBeenCalledTimes(1);
    expect(redisClient.eval).toHaveBeenCalledWith(RESET_WATERMARKS_IF_LEADER_SCRIPT, {
      arguments: [ownershipToken],
      keys: [leaderKey, watermarkKey],
    });
  });

  it('seeks every partition returned by the admin client', async () => {
    const redisClient = makeRedisClient();
    const consumer = makeConsumer();
    const partitions = [
      { high: '10', low: '0', offset: '0', partition: 0 },
      { high: '20', low: '0', offset: '0', partition: 1 },
      { high: '30', low: '0', offset: '0', partition: 2 },
    ];
    const { _admin: admin, admin: kafkaAdmin } = makeKafka(partitions);

    const subscriber = createSubscriber(redisClient as never);
    subscriber.consumer = consumer as never;
    subscriber.kafka = { admin: kafkaAdmin } as never;

    await subscriber.reseekToLatestMessages();

    expect(admin.fetchTopicOffsets).toHaveBeenCalledWith('test-topic');
    expect(consumer.seek).toHaveBeenCalledTimes(3);
    expect(consumer.seek).toHaveBeenCalledWith({ offset: '0', partition: 0, topic: 'test-topic' });
    expect(consumer.seek).toHaveBeenCalledWith({ offset: '0', partition: 1, topic: 'test-topic' });
    expect(consumer.seek).toHaveBeenCalledWith({ offset: '0', partition: 2, topic: 'test-topic' });
  });

  it('neither resets nor seeks once another instance holds the topic leadership', async () => {
    const consumer = makeConsumer();
    const { _admin: admin, admin: kafkaAdmin } = makeKafka([{ high: '1', low: '0', offset: '0', partition: 0 }]);

    const subscriber = createSubscriber(makeRedisClient(0));
    subscriber.consumer = consumer as never;
    subscriber.kafka = { admin: kafkaAdmin } as never;

    await expect(subscriber.reseekToLatestMessages()).rejects.toThrow(
      'Lost topic leadership while re-seeking consumer for test-topic',
    );
    expect(admin.fetchTopicOffsets).not.toHaveBeenCalled();
    expect(consumer.seek).not.toHaveBeenCalled();
  });
});

describe('RedisSubscriber.subscribeAsTopicConsumer', () => {
  const subscribeParams = { brokers: ['kafka:9092'], topic: 'test-topic' };

  const makeKafka = (partitions: { high: string; low: string; offset: string; partition: number }[]) => {
    const admin = {
      connect: jest.fn().mockResolvedValue(undefined),
      disconnect: jest.fn().mockResolvedValue(undefined),
      fetchTopicOffsets: jest.fn().mockResolvedValue(partitions),
    };
    return { _admin: admin, admin: jest.fn().mockReturnValue(admin) };
  };

  const makeRedisClient = () => ({ del: jest.fn().mockResolvedValue(1) });

  const createSubscriber = () => {
    mockGetRedisClient.mockReturnValue(makeRedisClient() as never);
    return new RedisSubscriber(subscribeParams, {});
  };

  it('computes seek offset from high/low', async () => {
    const callOrder: string[] = [];
    const consumer = {
      assignment: jest.fn().mockReturnValue([{ partition: 0, topic: 'test-topic' }]),
      connect: jest.fn().mockImplementation(async () => {
        callOrder.push('connect');
      }),
      run: jest.fn().mockImplementation(async () => {
        callOrder.push('run');
      }),
      seek: jest.fn().mockImplementation(() => {
        callOrder.push('seek');
      }),
      subscribe: jest.fn().mockImplementation(async () => {
        callOrder.push('subscribe');
      }),
    };
    const { _admin: admin, admin: kafkaAdmin } = makeKafka([
      { high: '5010', low: '0', offset: '0', partition: 0 },
    ]);
    admin.fetchTopicOffsets.mockImplementation(async () => {
      callOrder.push('fetchTopicOffsets');
      return [{ high: '5010', low: '0', offset: '0', partition: 0 }];
    });

    const subscriber = createSubscriber();
    subscriber.consumer = consumer as never;
    subscriber.kafka = { admin: kafkaAdmin } as never;

    await subscriber.subscribeAsTopicConsumer();

    expect(consumer.seek).toHaveBeenCalledWith({ offset: '10', partition: 0, topic: 'test-topic' });
    expect(admin.fetchTopicOffsets).toHaveBeenCalledWith('test-topic');
    expect(callOrder).toEqual(['connect', 'fetchTopicOffsets', 'subscribe', 'run', 'seek']);
  });

  it('clamps to low when topic has fewer than 5000 messages', async () => {
    const callOrder: string[] = [];
    const consumer = {
      assignment: jest.fn().mockReturnValue([{ partition: 0, topic: 'test-topic' }]),
      connect: jest.fn().mockImplementation(async () => {
        callOrder.push('connect');
      }),
      run: jest.fn().mockImplementation(async () => {
        callOrder.push('run');
      }),
      seek: jest.fn().mockImplementation(() => {
        callOrder.push('seek');
      }),
      subscribe: jest.fn().mockImplementation(async () => {
        callOrder.push('subscribe');
      }),
    };
    const { _admin: admin, admin: kafkaAdmin } = makeKafka([
      { high: '100', low: '0', offset: '0', partition: 0 },
    ]);
    admin.fetchTopicOffsets.mockImplementation(async () => {
      callOrder.push('fetchTopicOffsets');
      return [{ high: '100', low: '0', offset: '0', partition: 0 }];
    });

    const subscriber = createSubscriber();
    subscriber.consumer = consumer as never;
    subscriber.kafka = { admin: kafkaAdmin } as never;

    await subscriber.subscribeAsTopicConsumer();

    expect(consumer.seek).toHaveBeenCalledWith({ offset: '0', partition: 0, topic: 'test-topic' });
    expect(callOrder).toEqual(['connect', 'fetchTopicOffsets', 'subscribe', 'run', 'seek']);
  });

  it('disconnects the admin client when fetching topic offsets fails', async () => {
    const consumer = {
      assignment: jest.fn(),
      connect: jest.fn().mockResolvedValue(undefined),
    };
    const { _admin: admin, admin: kafkaAdmin } = makeKafka([]);
    const fetchError = new Error('offset lookup failed');
    admin.fetchTopicOffsets.mockRejectedValue(fetchError);
    const subscriber = createSubscriber();
    subscriber.consumer = consumer as never;
    subscriber.kafka = { admin: kafkaAdmin } as never;

    await expect(subscriber.subscribeAsTopicConsumer()).rejects.toThrow(fetchError);

    expect(admin.disconnect).toHaveBeenCalledTimes(1);
  });

  it('waits for the expected topic partition assignment', async () => {
    jest.useFakeTimers();
    try {
      const consumer = {
        assignment: jest.fn()
          .mockReturnValueOnce([{ partition: 0, topic: 'test-topic' }])
          .mockReturnValueOnce([{ partition: 0, topic: 'test-topic' }])
          .mockReturnValue([
            { partition: 0, topic: 'test-topic' },
            { partition: 1, topic: 'test-topic' },
          ]),
        connect: jest.fn().mockResolvedValue(undefined),
        run: jest.fn().mockResolvedValue(undefined),
        seek: jest.fn(),
        subscribe: jest.fn().mockResolvedValue(undefined),
      };
      const { admin: kafkaAdmin } = makeKafka([
        { high: '10', low: '0', offset: '0', partition: 0 },
        { high: '10', low: '0', offset: '0', partition: 1 },
      ]);
      const subscriber = createSubscriber();
      subscriber.consumer = consumer as never;
      subscriber.kafka = { admin: kafkaAdmin } as never;

      const subscribing = subscriber.subscribeAsTopicConsumer();
      await jest.advanceTimersByTimeAsync(TOPIC_CONSUMER_ASSIGNMENT_POLL_INTERVAL_MS * 2);
      await subscribing;

      expect(consumer.assignment).toHaveBeenCalledTimes(3);
      expect(subscriber.isTopicConsumerCaptureReady()).toBe(true);
    } finally {
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  it('rejects startup when partition assignment never becomes ready', async () => {
    jest.useFakeTimers();
    try {
      const consumer = {
        assignment: jest.fn().mockReturnValue([]),
        connect: jest.fn().mockResolvedValue(undefined),
        run: jest.fn().mockResolvedValue(undefined),
        seek: jest.fn(),
        subscribe: jest.fn().mockResolvedValue(undefined),
      };
      const { admin: kafkaAdmin } = makeKafka([
        { high: '10', low: '0', offset: '0', partition: 0 },
      ]);
      const subscriber = createSubscriber();
      subscriber.consumer = consumer as never;
      subscriber.kafka = { admin: kafkaAdmin } as never;
      const subscribing = expect(subscriber.subscribeAsTopicConsumer()).rejects.toThrow(
        'Timed out waiting for Kafka partition assignment for test-topic',
      );

      await jest.advanceTimersByTimeAsync(TOPIC_CONSUMER_ASSIGNMENT_TIMEOUT_MS);
      await subscribing;
    } finally {
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });
});

describe('RedisSubscriber.subscribe', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetRedisClient.mockReturnValue({ del: jest.fn().mockResolvedValue(1) } as never);
  });

  it('calls ensureTopicConsumerRunning with brokers and options', async () => {
    const subscriber = new RedisSubscriber({ brokers: ['kafka:9092'], topic: 'test-topic' }, {});

    await subscriber.subscribe();

    expect(mockEnsureTopicConsumerRunning).toHaveBeenCalledTimes(1);
    expect(mockEnsureTopicConsumerRunning).toHaveBeenCalledWith(
      { brokers: ['kafka:9092'], topic: 'test-topic' },
      { connectionTimeout: undefined, sasl: undefined, ssl: false },
    );
  });
});
