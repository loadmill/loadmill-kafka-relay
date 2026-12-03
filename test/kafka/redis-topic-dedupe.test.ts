import {
  APPEND_TOPIC_MESSAGE_IF_LEADER_SCRIPT,
  appendTopicMessageWithDedupe,
} from '../../src/kafka/subscribers/redis-topic-dedupe';

type RedisClientParam = Parameters<typeof appendTopicMessageWithDedupe>[0]['redisClient'];

describe('appendTopicMessageWithDedupe', () => {
  const baseParams = {
    leaderKey: 'kafka-relay:topics:test-topic:leader',
    maxMessages: 5000,
    messagesKey: 'kafka-relay:topics:test-topic:messages',
    offset: '29123',
    ownershipToken: 'test-instance:1',
    partition: 0,
    serializedMessage: '{"offset":"29123","partition":0}',
    timestamp: 1700000000000,
    ttlSeconds: 600,
    watermarkKey: 'kafka-relay:topics:test-topic:partition-offset-watermarks',
  };

  const append = (scriptResult: number) => {
    const evalMock = jest.fn().mockResolvedValue(scriptResult);
    const result = appendTopicMessageWithDedupe({
      ...baseParams,
      redisClient: { eval: evalMock } as unknown as RedisClientParam,
    });
    return { evalMock, result };
  };

  it('checks leadership, compares the offset and writes in one script call', async () => {
    const { evalMock, result } = append(1);

    await expect(result).resolves.toBe('inserted');
    expect(evalMock).toHaveBeenCalledTimes(1);
    expect(evalMock).toHaveBeenCalledWith(APPEND_TOPIC_MESSAGE_IF_LEADER_SCRIPT, {
      arguments: [
        baseParams.ownershipToken,
        '0',
        baseParams.offset,
        String(baseParams.timestamp),
        baseParams.serializedMessage,
        String(baseParams.maxMessages),
        String(baseParams.ttlSeconds),
      ],
      keys: [baseParams.leaderKey, baseParams.messagesKey, baseParams.watermarkKey],
    });
  });

  it('reports a duplicate when the offset is not newer than the watermark', async () => {
    await expect(append(0).result).resolves.toBe('duplicate');
  });

  it('reports not-leader when the ownership token no longer holds the topic leadership', async () => {
    await expect(append(-1).result).resolves.toBe('not-leader');
  });
});
