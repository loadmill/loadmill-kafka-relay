import { randomUUID } from 'crypto';

import { EachMessagePayload } from '@confluentinc/kafka-javascript/types/kafkajs';
import { createClient } from 'redis';

import { decode, UndecodableMessageError } from '../../src/kafka/schema-registry';
import {
  toTopicLeaderKey,
  toTopicPartitionOffsetWatermarksKey,
  toTopicSkippedMessagesKey,
} from '../../src/kafka/subscribers/redis-keys';
import { RedisSubscriber } from '../../src/kafka/subscribers/redis-subscriber';
import { getRedisClient } from '../../src/redis/redis-client';

jest.mock('../../src/redis/redis-client');
jest.mock('../../src/multi-instance', () => ({ thisRelayInstanceId: 'test-instance' }));
jest.mock('../../src/kafka/subscribers/topic-consumers-manager', () => ({ ensureTopicConsumerRunning: jest.fn() }));
jest.mock('../../src/kafka/schema-registry', () => ({
  ...jest.requireActual('../../src/kafka/schema-registry'),
  decode: jest.fn(),
}));

const mockDecode = decode as jest.MockedFunction<typeof decode>;
const mockGetRedisClient = getRedisClient as jest.MockedFunction<typeof getRedisClient>;

const LEADER = 'test-instance:1';
const SUCCESSOR = 'other-instance:1';
const TEST_TTL_SECONDS = 5;

const runRedisIntegrationTests = process.env.RUN_REDIS_INTEGRATION_TESTS === 'true';
const describeRedisIntegration = runRedisIntegrationTests ? describe : describe.skip;

const payload = (topic: string, offset: string): EachMessagePayload => ({
  heartbeat: jest.fn(),
  message: { headers: {}, key: null, offset, timestamp: '1700000000000', value: Buffer.from(`value-${offset}`) },
  partition: 0,
  pause: jest.fn(),
  topic,
} as unknown as EachMessagePayload);

const notFound = () => new UndecodableMessageError(31394, 'Confluent_Schema_Registry - Schema 31394 not found');

describeRedisIntegration('RedisSubscriber leadership-checked writes (Redis integration)', () => {
  const redisClient = createClient({
    url: process.env.REDIS_URL || 'redis://localhost:6379',
  });
  let isRedisAvailable = true;

  jest.setTimeout(20000);

  beforeAll(async () => {
    try {
      await redisClient.connect();
    } catch {
      isRedisAvailable = false;
    }
  });

  afterAll(async () => {
    if (redisClient.isOpen) {
      await redisClient.disconnect();
    }
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockGetRedisClient.mockReturnValue(redisClient as never);
  });

  const leaderSubscriber = async (topic: string) => {
    await redisClient.set(toTopicLeaderKey(topic), LEADER, { EX: TEST_TTL_SECONDS });
    return new RedisSubscriber({ brokers: ['kafka:9092'], topic }, {}, { ownershipToken: LEADER });
  };

  // Holds the schema lookup open until the test rejects it.
  const pendingLookup = () => {
    let rejectLookup: (error: Error) => void = () => undefined;
    mockDecode.mockImplementationOnce(() => new Promise((_, reject) => {
      rejectLookup = reject;
    }));
    return {
      reject: (error: Error) => rejectLookup(error),
      started: async () => {
        while (mockDecode.mock.calls.length === 0) {
          await new Promise((resolve) => setImmediate(resolve));
        }
      },
    };
  };

  it('records no skipped message when the consumer is fenced and replaced during a failing schema lookup', async () => {
    if (!isRedisAvailable) {
      return;
    }
    const topic = `it-leadership-${randomUUID()}`;
    const subscriber = await leaderSubscriber(topic);
    const lookup = pendingLookup();

    const adding = subscriber.addMessage(payload(topic, '7'));
    await lookup.started();
    subscriber.fence();
    await redisClient.set(toTopicLeaderKey(topic), SUCCESSOR, { EX: TEST_TTL_SECONDS });
    lookup.reject(notFound());
    await adding;

    expect(await redisClient.zCard(toTopicSkippedMessagesKey(topic))).toBe(0);
  });

  it('records no skipped message once a successor holds leadership, even without the local fence', async () => {
    if (!isRedisAvailable) {
      return;
    }
    const topic = `it-leadership-${randomUUID()}`;
    const subscriber = await leaderSubscriber(topic);
    const lookup = pendingLookup();

    const adding = subscriber.addMessage(payload(topic, '7'));
    await lookup.started();
    await redisClient.set(toTopicLeaderKey(topic), SUCCESSOR, { EX: TEST_TTL_SECONDS });
    lookup.reject(notFound());
    await adding;

    expect(await redisClient.zCard(toTopicSkippedMessagesKey(topic))).toBe(0);
  });

  it('records the skipped message while the consumer holds leadership', async () => {
    if (!isRedisAvailable) {
      return;
    }
    const topic = `it-leadership-${randomUUID()}`;
    const subscriber = await leaderSubscriber(topic);
    mockDecode.mockRejectedValueOnce(notFound());

    await subscriber.addMessage(payload(topic, '7'));

    const skipped = await redisClient.zRange(toTopicSkippedMessagesKey(topic), 0, -1);
    expect(skipped.map((record) => JSON.parse(record))).toEqual([
      { offset: '7', partition: 0, reason: 'Confluent_Schema_Registry - Schema 31394 not found', schemaId: 31394, timestamp: 1700000000000 },
    ]);
    expect(await redisClient.ttl(toTopicSkippedMessagesKey(topic))).toBeGreaterThan(0);
  });

  it('keeps the successor\'s watermarks when a replaced consumer re-seeks', async () => {
    if (!isRedisAvailable) {
      return;
    }
    const topic = `it-leadership-${randomUUID()}`;
    const subscriber = await leaderSubscriber(topic);
    subscriber.consumer = { seek: jest.fn() } as never;
    subscriber.kafka = { admin: jest.fn() } as never;
    await redisClient.set(toTopicLeaderKey(topic), SUCCESSOR, { EX: TEST_TTL_SECONDS });
    await redisClient.hSet(toTopicPartitionOffsetWatermarksKey(topic), '0', '42');

    await expect(subscriber.reseekToLatestMessages()).rejects.toThrow(
      `Lost topic leadership while re-seeking consumer for ${topic}`,
    );

    expect(await redisClient.hGet(toTopicPartitionOffsetWatermarksKey(topic), '0')).toBe('42');
    await redisClient.del(toTopicPartitionOffsetWatermarksKey(topic));
  });
});
