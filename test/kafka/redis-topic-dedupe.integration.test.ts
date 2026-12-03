import { randomUUID } from 'crypto';

import { createClient } from 'redis';

import {
  toTopicLeaderKey,
  toTopicMessagesKey,
  toTopicPartitionOffsetWatermarksKey,
} from '../../src/kafka/subscribers/redis-keys';
import { appendTopicMessageWithDedupe } from '../../src/kafka/subscribers/redis-topic-dedupe';

jest.mock('../../src/multi-instance', () => ({ thisRelayInstanceId: 'test-instance' }));

type StoredMessage = {
  offset: string;
  partition: number;
  value: string;
};

const runRedisIntegrationTests = process.env.RUN_REDIS_INTEGRATION_TESTS === 'true';
const describeRedisIntegration = runRedisIntegrationTests ? describe : describe.skip;

const LEADER = 'test-instance:1';
const SUCCESSOR = 'other-instance:1';

describeRedisIntegration('redis topic dedupe integration', () => {
  const TEST_TTL_SECONDS = 5;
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

  it('dedupes repeated sequential writes for the same partition+offset', async () => {
    if (!isRedisAvailable) {
      return;
    }
    const topic = `it-dedupe-${randomUUID()}`;
    const messagesKey = toTopicMessagesKey(topic);
    const watermarkKey = toTopicPartitionOffsetWatermarksKey(topic);
    const leaderKey = toTopicLeaderKey(topic);
    await redisClient.del([messagesKey, watermarkKey]);
    await redisClient.set(leaderKey, LEADER, { EX: TEST_TTL_SECONDS });

    const first = await appendTopicMessageWithDedupe({
      leaderKey,
      maxMessages: 5000,
      messagesKey,
      offset: '500',
      ownershipToken: LEADER,
      partition: 0,
      redisClient,
      serializedMessage: JSON.stringify({
        offset: '500',
        partition: 0,
        value: 'payload-1',
      }),
      timestamp: 1000,
      ttlSeconds: TEST_TTL_SECONDS,
      watermarkKey,
    });

    const second = await appendTopicMessageWithDedupe({
      leaderKey,
      maxMessages: 5000,
      messagesKey,
      offset: '500',
      ownershipToken: LEADER,
      partition: 0,
      redisClient,
      serializedMessage: JSON.stringify({
        offset: '500',
        partition: 0,
        value: 'payload-2',
      }),
      timestamp: 1001,
      ttlSeconds: TEST_TTL_SECONDS,
      watermarkKey,
    });

    const [serializedMessages, watermark] = await Promise.all([
      redisClient.zRange(messagesKey, 0, -1),
      redisClient.hGet(watermarkKey, '0'),
    ]);

    expect(first).toBe('inserted');
    expect(second).toBe('duplicate');
    expect(serializedMessages).toHaveLength(1);
    expect(watermark).toBe('500');
    const parsed = JSON.parse(serializedMessages[0]) as StoredMessage;
    expect(parsed.partition).toBe(0);
    expect(parsed.offset).toBe('500');
    expect(parsed.value).toBe('payload-1');
  });

  it('dedupes per partition (same offset can be inserted once in each partition)', async () => {
    if (!isRedisAvailable) {
      return;
    }
    const topic = `it-dedupe-${randomUUID()}`;
    const messagesKey = toTopicMessagesKey(topic);
    const watermarkKey = toTopicPartitionOffsetWatermarksKey(topic);
    const leaderKey = toTopicLeaderKey(topic);
    await redisClient.del([messagesKey, watermarkKey]);
    await redisClient.set(leaderKey, LEADER, { EX: TEST_TTL_SECONDS });

    const results = [];
    results.push(await appendTopicMessageWithDedupe({
      leaderKey,
      maxMessages: 5000,
      messagesKey,
      offset: '42',
      ownershipToken: LEADER,
      partition: 0,
      redisClient,
      serializedMessage: JSON.stringify({ offset: '42', partition: 0, value: 'p0' }),
      timestamp: 1000,
      ttlSeconds: TEST_TTL_SECONDS,
      watermarkKey,
    }));
    results.push(await appendTopicMessageWithDedupe({
      leaderKey,
      maxMessages: 5000,
      messagesKey,
      offset: '42',
      ownershipToken: LEADER,
      partition: 1,
      redisClient,
      serializedMessage: JSON.stringify({ offset: '42', partition: 1, value: 'p1' }),
      timestamp: 1001,
      ttlSeconds: TEST_TTL_SECONDS,
      watermarkKey,
    }));
    results.push(await appendTopicMessageWithDedupe({
      leaderKey,
      maxMessages: 5000,
      messagesKey,
      offset: '42',
      ownershipToken: LEADER,
      partition: 0,
      redisClient,
      serializedMessage: JSON.stringify({ offset: '42', partition: 0, value: 'p0-dup' }),
      timestamp: 1002,
      ttlSeconds: TEST_TTL_SECONDS,
      watermarkKey,
    }));
    results.push(await appendTopicMessageWithDedupe({
      leaderKey,
      maxMessages: 5000,
      messagesKey,
      offset: '42',
      ownershipToken: LEADER,
      partition: 1,
      redisClient,
      serializedMessage: JSON.stringify({ offset: '42', partition: 1, value: 'p1-dup' }),
      timestamp: 1003,
      ttlSeconds: TEST_TTL_SECONDS,
      watermarkKey,
    }));

    const [serializedMessages, watermark0, watermark1] = await Promise.all([
      redisClient.zRange(messagesKey, 0, -1),
      redisClient.hGet(watermarkKey, '0'),
      redisClient.hGet(watermarkKey, '1'),
    ]);

    expect(results).toEqual(['inserted', 'inserted', 'duplicate', 'duplicate']);
    expect(watermark0).toBe('42');
    expect(watermark1).toBe('42');
    expect(serializedMessages).toHaveLength(2);
    const uniquePartitionOffsets = new Set(
      serializedMessages.map((message) => {
        const parsed = JSON.parse(message) as StoredMessage;
        return `${parsed.partition}:${parsed.offset}`;
      }),
    );
    expect(uniquePartitionOffsets.size).toBe(2);
  });
  const appendParams = (topic: string, ownershipToken: string, offset: string, partition = 0) => ({
    leaderKey: toTopicLeaderKey(topic),
    maxMessages: 5000,
    messagesKey: toTopicMessagesKey(topic),
    offset,
    ownershipToken,
    partition,
    redisClient,
    serializedMessage: JSON.stringify({ offset, owner: ownershipToken, partition }),
    timestamp: Number(offset.slice(-6)),
    ttlSeconds: TEST_TTL_SECONDS,
    watermarkKey: toTopicPartitionOffsetWatermarksKey(topic),
  });

  it('rejects a fenced consumer\'s in-flight write once a successor has stored newer offsets', async () => {
    if (!isRedisAvailable) {
      return;
    }
    const topic = `it-dedupe-${randomUUID()}`;
    const leaderKey = toTopicLeaderKey(topic);

    // The old leader is fenced and its lease passes to a successor, which stores offsets 41 and 42.
    await redisClient.set(leaderKey, SUCCESSOR, { EX: TEST_TTL_SECONDS });
    const successorResults = [
      await appendTopicMessageWithDedupe(appendParams(topic, SUCCESSOR, '41')),
      await appendTopicMessageWithDedupe(appendParams(topic, SUCCESSOR, '42')),
    ];
    // The old leader's append of offset 41, already in flight when it was fenced, lands last.
    const staleResult = await appendTopicMessageWithDedupe(appendParams(topic, LEADER, '41'));

    const [serializedMessages, watermark] = await Promise.all([
      redisClient.zRange(toTopicMessagesKey(topic), 0, -1),
      redisClient.hGet(toTopicPartitionOffsetWatermarksKey(topic), '0'),
    ]);
    expect(successorResults).toEqual(['inserted', 'inserted']);
    expect(staleResult).toBe('not-leader');
    expect(watermark).toBe('42');
    expect(serializedMessages.map((message) => JSON.parse(message).owner)).toEqual([SUCCESSOR, SUCCESSOR]);
  });

  it('writes nothing when no instance holds the topic leadership', async () => {
    if (!isRedisAvailable) {
      return;
    }
    const topic = `it-dedupe-${randomUUID()}`;

    const result = await appendTopicMessageWithDedupe(appendParams(topic, LEADER, '1'));

    const [messageCount, watermarkExists] = await Promise.all([
      redisClient.zCard(toTopicMessagesKey(topic)),
      redisClient.exists(toTopicPartitionOffsetWatermarksKey(topic)),
    ]);
    expect(result).toBe('not-leader');
    expect(messageCount).toBe(0);
    expect(watermarkExists).toBe(0);
  });

  it('compares offsets beyond 2^53 and of different lengths without precision loss', async () => {
    if (!isRedisAvailable) {
      return;
    }
    const topic = `it-dedupe-${randomUUID()}`;
    await redisClient.set(toTopicLeaderKey(topic), LEADER, { EX: TEST_TTL_SECONDS });

    const results = [
      await appendTopicMessageWithDedupe(appendParams(topic, LEADER, '99')),
      await appendTopicMessageWithDedupe(appendParams(topic, LEADER, '100')),
      await appendTopicMessageWithDedupe(appendParams(topic, LEADER, '9007199254740992', 1)),
      await appendTopicMessageWithDedupe(appendParams(topic, LEADER, '9007199254740993', 1)),
      await appendTopicMessageWithDedupe(appendParams(topic, LEADER, '9007199254740992', 1)),
    ];

    const [watermark0, watermark1] = await Promise.all([
      redisClient.hGet(toTopicPartitionOffsetWatermarksKey(topic), '0'),
      redisClient.hGet(toTopicPartitionOffsetWatermarksKey(topic), '1'),
    ]);
    expect(results).toEqual(['inserted', 'inserted', 'inserted', 'inserted', 'duplicate']);
    expect(watermark0).toBe('100');
    expect(watermark1).toBe('9007199254740993');
  });
});
