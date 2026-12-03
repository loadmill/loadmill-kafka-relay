import { EachMessagePayload } from '@confluentinc/kafka-javascript/types/kafkajs';

import { noMessageFoundReason } from '../../src/kafka/consume';
import { decode, UndecodableMessageError } from '../../src/kafka/schema-registry';
import { getSkippedMessages } from '../../src/kafka/subscribers';
import { RedisSubscriber } from '../../src/kafka/subscribers/redis-subscriber';
import { APPEND_TOPIC_MESSAGE_IF_LEADER_SCRIPT } from '../../src/kafka/subscribers/redis-topic-dedupe';
import { Subscriber } from '../../src/kafka/subscribers/subscriber';
import { RECORD_SKIPPED_MESSAGE_IF_LEADER_SCRIPT } from '../../src/kafka/subscribers/undecodable-messages';
import { getRedisClient } from '../../src/redis/redis-client';

jest.mock('../../src/redis/redis-client');
jest.mock('../../src/multi-instance', () => ({ thisRelayInstanceId: 'test-instance' }));
jest.mock('../../src/kafka/subscribers/topic-consumers-manager', () => ({ ensureTopicConsumerRunning: jest.fn() }));
jest.mock('../../src/kafka/schema-registry', () => ({
  ...jest.requireActual('../../src/kafka/schema-registry'),
  decode: jest.fn(),
}));
jest.mock('../../src/kafka/subscribers', () => ({ getSkippedMessages: jest.fn() }));

const mockDecode = decode as jest.MockedFunction<typeof decode>;
const mockGetRedisClient = getRedisClient as jest.MockedFunction<typeof getRedisClient>;
const mockGetSkippedMessages = getSkippedMessages as jest.MockedFunction<typeof getSkippedMessages>;

const topic = 'core.fct.captured-order.test';
const notFound = () => new UndecodableMessageError(31394, 'Confluent_Schema_Registry - Schema 31394 not found');

const payload = (offset: string, value = `value-${offset}`): EachMessagePayload => ({
  heartbeat: jest.fn(),
  message: { headers: {}, key: null, offset, timestamp: '1700000000000', value: Buffer.from(value) },
  partition: 0,
  pause: jest.fn(),
  topic,
} as unknown as EachMessagePayload);

// Each write is one leader-checked script; `leader` controls whether this consumer still holds the topic.
const makeRedisClient = ({ leader = true } = {}) => ({
  eval: jest.fn().mockImplementation(async (script: string) => {
    if (!leader) {
      return script === APPEND_TOPIC_MESSAGE_IF_LEADER_SCRIPT ? -1 : 0;
    }
    return 1;
  }),
});

const evalCalls = (redisClient: ReturnType<typeof makeRedisClient>, script: string) =>
  redisClient.eval.mock.calls.filter(([calledScript]) => calledScript === script);

beforeEach(() => {
  jest.clearAllMocks();
  mockDecode.mockImplementation(async (value: Buffer) => value?.toString());
});

describe('Subscriber.addMessage (single instance)', () => {
  const subscriber = () => new Subscriber({ brokers: ['kafka:9092'], topic }, {}, undefined, undefined, false);

  it('skips an undecodable message, records it and keeps the valid message after it', async () => {
    const s = subscriber();
    mockDecode.mockRejectedValueOnce(notFound());

    await expect(s.addMessage(payload('0'))).resolves.toBeUndefined();
    await s.addMessage(payload('1', 'valid-marker'));

    expect((await s.getMessages()).map((m) => m.value)).toEqual(['valid-marker']);
    expect(await s.getSkippedMessages()).toEqual([
      { offset: '0', partition: 0, reason: 'Confluent_Schema_Registry - Schema 31394 not found', schemaId: 31394, timestamp: 1700000000000 },
    ]);
  });

  it('rethrows any other decode error so the consumer retries the message', async () => {
    const s = subscriber();
    const outage = new Error('connect ECONNREFUSED');
    mockDecode.mockRejectedValueOnce(outage);

    await expect(s.addMessage(payload('0'))).rejects.toBe(outage);
    expect(await s.getSkippedMessages()).toEqual([]);
  });
});

describe('fromKafkaToConsumedMessage with real decode', () => {
  it('keeps a message whose headers are a string and a repeated key (array)', async () => {
    const realDecode = jest.requireActual('../../src/kafka/schema-registry').decode;
    mockDecode.mockImplementation(realDecode);
    const { fromKafkaToConsumedMessage } = jest.requireActual('../../src/kafka/subscribers/messages');
    const message = {
      headers: { 'x-repeated': ['one', 'two', 'three', 'four', 'five'], 'x-trace': 'trace-abcdef' },
      key: null,
      offset: '0',
      timestamp: '1700000000000',
      value: Buffer.from('plain value'),
    };

    const consumed = await fromKafkaToConsumedMessage(message);

    expect(consumed.headers).toEqual({ 'x-repeated': 'one,two,three,four,five', 'x-trace': 'trace-abcdef' });
    expect(consumed.value).toBe('plain value');
  });
});

describe('RedisSubscriber.addMessage (multi instance)', () => {
  const ownershipToken = 'test-instance:1';
  const leaderKey = 'kafka-relay:topics:v3:core.fct.captured-order.test:leader';
  const skippedKey = 'kafka-relay:topics:v3:core.fct.captured-order.test:skipped-messages';
  const messagesKey = 'kafka-relay:topics:v3:core.fct.captured-order.test:messages';
  const subscriber = (redisClient: ReturnType<typeof makeRedisClient>) => {
    mockGetRedisClient.mockReturnValue(redisClient as never);
    return new RedisSubscriber({ brokers: ['kafka:9092'], topic }, {}, { asTopicConsumer: true, ownershipToken });
  };

  it('records the undecodable message under the topic\'s skipped key, checked against leadership, and stores no message', async () => {
    const redisClient = makeRedisClient();
    mockDecode.mockRejectedValueOnce(notFound());

    await expect(subscriber(redisClient).addMessage(payload('7'))).resolves.toBeUndefined();

    expect(redisClient.eval).toHaveBeenCalledTimes(1);
    expect(redisClient.eval).toHaveBeenCalledWith(RECORD_SKIPPED_MESSAGE_IF_LEADER_SCRIPT, {
      arguments: [
        ownershipToken,
        '1700000000000',
        JSON.stringify({
          offset: '7',
          partition: 0,
          reason: 'Confluent_Schema_Registry - Schema 31394 not found',
          schemaId: 31394,
          timestamp: 1700000000000,
        }),
        '5000',
        '600',
      ],
      keys: [leaderKey, skippedKey],
    });
  });

  it('stores the valid message that follows an undecodable one', async () => {
    const redisClient = makeRedisClient();
    const s = subscriber(redisClient);
    mockDecode.mockRejectedValueOnce(notFound());

    await s.addMessage(payload('7'));
    await s.addMessage(payload('8', '{"orderId":"valid-marker"}'));

    const stored = evalCalls(redisClient, APPEND_TOPIC_MESSAGE_IF_LEADER_SCRIPT);
    expect(stored).toHaveLength(1);
    const { arguments: args, keys } = stored[0][1] as { arguments: string[]; keys: string[] };
    expect(keys).toEqual([leaderKey, messagesKey, 'kafka-relay:topics:v3:core.fct.captured-order.test:partition-offset-watermarks']);
    expect(args[0]).toBe(ownershipToken);
    expect(JSON.parse(args[4])).toMatchObject({ offset: '8', value: '{"orderId":"valid-marker"}' });
  });

  it('rethrows any other decode error and writes nothing', async () => {
    const redisClient = makeRedisClient();
    const outage = new Error('Confluent_Schema_Registry - Internal Server Error');
    mockDecode.mockRejectedValueOnce(outage);

    await expect(subscriber(redisClient).addMessage(payload('7'))).rejects.toBe(outage);
    expect(redisClient.eval).not.toHaveBeenCalled();
  });

  it('writes no skipped message when the consumer is fenced while the schema lookup is in flight', async () => {
    const redisClient = makeRedisClient();
    const s = subscriber(redisClient);
    let rejectLookup: (error: Error) => void = () => undefined;
    mockDecode.mockImplementationOnce(() => new Promise((_, reject) => {
      rejectLookup = reject;
    }));

    const adding = s.addMessage(payload('7'));
    while (mockDecode.mock.calls.length === 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    s.fence();
    rejectLookup(notFound());

    await expect(adding).resolves.toBeUndefined();
    expect(redisClient.eval).not.toHaveBeenCalled();
  });

  it('writes nothing once another instance holds the topic leadership', async () => {
    const redisClient = makeRedisClient({ leader: false });
    const s = subscriber(redisClient);
    mockDecode.mockRejectedValueOnce(notFound());

    await expect(s.addMessage(payload('7'))).resolves.toBeUndefined();
    await expect(s.addMessage(payload('8'))).resolves.toBeUndefined();

    // Both writes were attempted and rejected by the leadership check inside the script.
    expect(evalCalls(redisClient, RECORD_SKIPPED_MESSAGE_IF_LEADER_SCRIPT)).toHaveLength(1);
    expect(evalCalls(redisClient, APPEND_TOPIC_MESSAGE_IF_LEADER_SCRIPT)).toHaveLength(1);
  });
});

describe('noMessageFoundReason', () => {
  it('names the skipped messages instead of the filter', async () => {
    mockGetSkippedMessages.mockResolvedValue([
      { offset: '7', partition: 0, reason: 'Schema 31394 not found', schemaId: 31394, timestamp: 1 },
    ]);

    await expect(noMessageFoundReason('id', 'valid-marker')).resolves.toBe(
      'No message found. 1 message on this topic could not be decoded and was skipped ' +
      '(schema ID 31394 not found in the schema registry). The message you are waiting for may be one of them: ' +
      'check the producer\'s schema.',
    );
  });

  it('keeps the existing hints when nothing was skipped', async () => {
    mockGetSkippedMessages.mockResolvedValue([]);

    await expect(noMessageFoundReason('id', 'x')).resolves.toBe('No message found. Maybe your regex filter is too restrictive?');
    await expect(noMessageFoundReason('id')).resolves.toBe(
      'No message found. Maybe the topic you provided when subscribing is either empty or not spelled correctly?',
    );
  });
});
