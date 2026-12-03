import { RedisClient } from '../../redis/types';

export type AppendResult = 'inserted' | 'duplicate' | 'not-leader';

type AppendTopicMessageParams = {
  leaderKey: string;
  maxMessages: number;
  messagesKey: string;
  offset: string;
  ownershipToken: string;
  partition: number;
  redisClient: RedisClient;
  serializedMessage: string;
  timestamp: number;
  ttlSeconds: number;
  watermarkKey: string;
};

// The leadership check, the watermark comparison and the write run as one Redis script, so nothing
// can change the leader or the watermark in between. A consumer whose leadership has passed to
// another instance can therefore never store a message or move a partition watermark backward,
// even if its write was already in flight when it was fenced.
// Offsets are compared as decimal strings (length, then lexicographic): Kafka offsets are 64-bit
// and Lua numbers lose precision above 2^53.
// KEYS: leader, messages, watermarks
// ARGV: ownership token, partition, offset, score, message, max messages, TTL seconds
// Returns -1 when not the leader, 0 for a duplicate, 1 when stored.
export const APPEND_TOPIC_MESSAGE_IF_LEADER_SCRIPT = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then
  return -1
end
local current = redis.call('HGET', KEYS[3], ARGV[2])
if current then
  local incoming = ARGV[3]
  if string.len(incoming) < string.len(current)
    or (string.len(incoming) == string.len(current) and incoming <= current) then
    return 0
  end
end
redis.call('ZADD', KEYS[2], ARGV[4], ARGV[5])
redis.call('ZREMRANGEBYRANK', KEYS[2], 0, -(tonumber(ARGV[6]) + 1))
redis.call('HSET', KEYS[3], ARGV[2], ARGV[3])
redis.call('EXPIRE', KEYS[2], ARGV[7])
redis.call('EXPIRE', KEYS[3], ARGV[7])
return 1
`.trim();

export const appendTopicMessageWithDedupe = async (
  {
    leaderKey,
    maxMessages,
    messagesKey,
    offset,
    ownershipToken,
    partition,
    redisClient,
    serializedMessage,
    timestamp,
    ttlSeconds,
    watermarkKey,
  }: AppendTopicMessageParams,
): Promise<AppendResult> => {
  const result = Number(await redisClient.eval(APPEND_TOPIC_MESSAGE_IF_LEADER_SCRIPT, {
    arguments: [
      ownershipToken,
      partition.toString(),
      offset,
      String(timestamp),
      serializedMessage,
      String(maxMessages),
      String(ttlSeconds),
    ],
    keys: [leaderKey, messagesKey, watermarkKey],
  }));

  if (result === 1) {
    return 'inserted';
  }
  return result === 0 ? 'duplicate' : 'not-leader';
};
