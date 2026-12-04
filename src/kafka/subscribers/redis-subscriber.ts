
import {
  Consumer,
  EachMessagePayload,
  PartitionOffset,
} from '@confluentinc/kafka-javascript/types/kafkajs';

import log from '../../log';
import { thisRelayInstanceId } from '../../multi-instance';
import { getRedisClient } from '../../redis/redis-client';
import { RedisClient } from '../../redis/types';
import { ConsumedMessage, SubscribeOptions, SubscribeParams } from '../../types';
import { KafkaType } from '../../types/kafkajs-confluent';
import { UndecodableMessageError } from '../schema-registry';

import {
  MAX_TOPIC_MESSAGES_LENGTH,
  TOPIC_CONSUMER_ASSIGNMENT_POLL_INTERVAL_MS,
  TOPIC_CONSUMER_ASSIGNMENT_TIMEOUT_MS,
  TOPIC_MESSAGES_TTL_SECONDS,
} from './constants';
import {
  fromKafkaToConsumedMessage,
  getMessagesFromRedis,
  normalizeConsumedMessageValue,
} from './messages';
import {
  toTopicLeaderKey,
  toTopicMessagesKey,
  toTopicPartitionOffsetWatermarksKey,
} from './redis-keys';
import { appendTopicMessageWithDedupe } from './redis-topic-dedupe';
import { ShallowSubscriber, Subscriber } from './subscriber';
import { ensureTopicConsumerRunning } from './topic-consumers-manager';
import { toTopicGroupId } from './topic-utils';
import {
  getSkippedMessagesFromRedis,
  logSkippedMessage,
  recordSkippedMessageInRedis,
  SkippedMessage,
  toSkippedMessage,
} from './undecodable-messages';

// KEYS: leader, watermarks; ARGV: ownership token. Returns 0 when not the leader, 1 when reset.
export const RESET_WATERMARKS_IF_LEADER_SCRIPT = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then
  return 0
end
redis.call('DEL', KEYS[2])
return 1
`.trim();

export type RedisSubscriberOptions = {
  asTopicConsumer?: boolean;
  debugParams?: { instanceId: string };
  // Leadership token of the topic consumer. Every write to the shared topic state is checked
  // against the topic's leader key in Redis, so only the current leader's consumer can write.
  ownershipToken?: string;
  takeOverParams?: TakeOverParams;
};

export class RedisSubscriber extends Subscriber {
  private expectedTopicPartitions: number[] = [];
  // Set when the topic consumer manager stops this consumer, so it stops writing at once instead of
  // waiting for a slow Kafka disconnect. The guarantee against racing a successor leader is the
  // leadership check that runs inside each Redis write; this flag only avoids pointless work.
  private fenced = false;
  private readonly ownershipToken?: string;
  private redisClient: RedisClient = getRedisClient();
  readonly instanceId: string = thisRelayInstanceId;

  constructor(
    subscribeParams: SubscribeParams,
    subscribeOptions: SubscribeOptions,
    options?: RedisSubscriberOptions,
  ) {
    const { takeOverParams, debugParams, asTopicConsumer = false, ownershipToken } = options ?? {};
    const groupId = asTopicConsumer ? toTopicGroupId(subscribeParams.topic) : undefined;
    super(subscribeParams, subscribeOptions, takeOverParams?.id, groupId, asTopicConsumer);
    takeOverParams && (this.timeOfSubscription = takeOverParams.timeOfSubscription);
    debugParams && (this.instanceId = debugParams.instanceId);
    this.ownershipToken = ownershipToken;
  }

  fence(): void {
    this.fenced = true;
  }

  isFenced(): boolean {
    return this.fenced;
  }

  async addMessage(payload: EachMessagePayload): Promise<void> {
    const { message, partition } = payload;
    const ownershipToken = this.ownershipToken;
    if (!ownershipToken) {
      log.error({ offset: message.offset, partition, topic: this.topic }, 'Dropped message: topic consumer has no ownership token');
      return;
    }
    if (this.fenced) {
      this.logDroppedMessage(message.offset, partition);
      return;
    }
    let consumedMessage: ConsumedMessage;
    try {
      consumedMessage = await fromKafkaToConsumedMessage(message);
    } catch (error) {
      if (!(error instanceof UndecodableMessageError)) {
        throw error;
      }
      // Decoding awaits the schema registry, so the consumer may have been fenced meanwhile.
      if (this.fenced) {
        this.logDroppedMessage(message.offset, partition);
        return;
      }
      const skipped = toSkippedMessage(payload, error);
      const recorded = await recordSkippedMessageInRedis(this.redisClient, this.topic, ownershipToken, skipped);
      if (!recorded) {
        this.logDroppedMessage(message.offset, partition);
        return;
      }
      logSkippedMessage(this.topic, skipped);
      return;
    }

    // Normalize the value to ensure Avro union types are type mapped
    const normalizedValue = normalizeConsumedMessageValue(consumedMessage.value);

    const messageToStore = {
      ...consumedMessage,
      partition,
      value: normalizedValue,
    };

    // Decoding awaits the schema registry, so the consumer may have been fenced meanwhile.
    if (this.fenced) {
      this.logDroppedMessage(message.offset, partition);
      return;
    }

    const serializedMessage = JSON.stringify(messageToStore);
    const messagesKey = toTopicMessagesKey(this.topic);
    const watermarkKey = toTopicPartitionOffsetWatermarksKey(this.topic);
    const result = await appendTopicMessageWithDedupe({
      leaderKey: toTopicLeaderKey(this.topic),
      maxMessages: MAX_TOPIC_MESSAGES_LENGTH,
      messagesKey,
      offset: message.offset,
      ownershipToken,
      partition,
      redisClient: this.redisClient,
      serializedMessage,
      timestamp: Number(message.timestamp),
      ttlSeconds: TOPIC_MESSAGES_TTL_SECONDS,
      watermarkKey,
    });
    if (result === 'duplicate') {
      log.debug({ offset: message.offset, partition, topic: this.topic }, 'Skipped duplicate topic message');
    } else if (result === 'not-leader') {
      this.logDroppedMessage(message.offset, partition);
    }
  }

  private logDroppedMessage(offset: string, partition: number): void {
    log.debug({ offset, partition, topic: this.topic }, 'Dropped message: topic consumer is fenced or no longer the topic leader');
  }

  // Re-seeks a running topic consumer to latest messages and resets the
  // deduplication watermark so replayed messages are not silently dropped.
  // The reset is leader-checked like every other write: a stale re-seek must not clear the
  // watermarks a successor leader is already advancing.
  async reseekToLatestMessages(): Promise<void> {
    if (!this.consumer || !this.kafka) {
      throw new Error('Kafka consumer is not initialized');
    }
    if (!this.ownershipToken) {
      throw new Error(`Topic consumer for ${this.topic} has no ownership token`);
    }
    const reset = await this.redisClient.eval(RESET_WATERMARKS_IF_LEADER_SCRIPT, {
      arguments: [this.ownershipToken],
      keys: [toTopicLeaderKey(this.topic), toTopicPartitionOffsetWatermarksKey(this.topic)],
    });
    if (Number(reset) !== 1) {
      throw new Error(`Lost topic leadership while re-seeking consumer for ${this.topic}`);
    }
    const partitions = await getSeekOffsets(this.kafka, this.topic);
    await seekToPartitions(this.consumer, partitions, this.topic);
  }

  // Used when this subscriber acts as the shared topic consumer (asTopicConsumer = true).
  async subscribeAsTopicConsumer(): Promise<void> {
    if (!this.consumer || !this.kafka) {
      throw new Error('Kafka consumer is not initialized');
    }

    await this.consumer.connect();
    const partitions = await getSeekOffsets(this.kafka, this.topic);
    this.expectedTopicPartitions = partitions.map(({ partition }) => partition);
    await this.consumer.subscribe({ topic: this.topic });
    await this.consumer.run({
      eachMessage: async (payload) => {
        await this.addMessage(payload);
      },
    });
    await seekToPartitions(this.consumer, partitions, this.topic);
    await waitForTopicAssignments(this, this.topic);
  }

  // In multi-instance mode we keep *one* Kafka consumer per topic (per cluster) and store messages once.
  // Each subscriber only records metadata (id/topic/subscription time) and reads from the topic list.
  async subscribe(): Promise<void> {
    await ensureTopicConsumerRunning(
      { brokers: this.kafkaConfig.brokers, topic: this.topic },
      {
        connectionTimeout: this.kafkaConfig.connectionTimeout,
        sasl: this.kafkaConfig.sasl,
        ssl: this.kafkaConfig.ssl,
      },
    );
  }

  async getMessages(limit: number, offset: number): Promise<ConsumedMessage[]> {
    return await getMessagesFromRedis(this.topic, limit, offset);
  }

  async getSkippedMessages(): Promise<SkippedMessage[]> {
    return await getSkippedMessagesFromRedis(this.topic);
  }

  isTopicConsumerCaptureReady(): boolean {
    if (!this.consumer || this.expectedTopicPartitions.length === 0) {
      return false;
    }

    const assignedPartitions = new Set(
      this.consumer.assignment()
        .filter(({ topic }) => topic === this.topic)
        .map(({ partition }) => partition),
    );
    return this.expectedTopicPartitions.every((partition) => assignedPartitions.has(partition));
  }
}

export type RedisSubscribers = {
  [id: string]: RedisSubscriber;
};

export type TakeOverParams = {
  id: string;
  timeOfSubscription: number;
};

export type ShallowRedisSubscribers = {
  [id: string]: ShallowRedisSubscriber;
};

export type ShallowRedisSubscriber = ShallowSubscriber & Pick<RedisSubscriber, 'instanceId'>;

const getSeekOffsets = async (
  kafka: NonNullable<KafkaType>,
  topic: string,
): Promise<PartitionOffset[]> => {
  const admin = kafka.admin();
  await admin.connect();
  try {
    const offsets = await admin.fetchTopicOffsets(topic);
    return offsets.map(({ partition, high, low }) => ({
      offset: String(Math.max(Number(low), Number(high) - MAX_TOPIC_MESSAGES_LENGTH)),
      partition,
    }));
  } finally {
    await admin.disconnect();
  }
};

const seekToPartitions = async (consumer: Consumer, partitions: PartitionOffset[], topic: string) => {
  await Promise.all(
    partitions.map(({ offset, partition }) =>
      consumer.seek({ offset, partition, topic }),
    ),
  );
};

const waitForTopicAssignments = async (
  subscriber: RedisSubscriber,
  topic: string,
): Promise<void> => {
  const deadline = Date.now() + TOPIC_CONSUMER_ASSIGNMENT_TIMEOUT_MS;
  let lastAssignmentError: unknown;

  while (Date.now() < deadline) {
    try {
      if (subscriber.isTopicConsumerCaptureReady()) {
        return;
      }
    } catch (error) {
      lastAssignmentError = error;
    }

    await new Promise((resolve) => setTimeout(
      resolve,
      Math.min(TOPIC_CONSUMER_ASSIGNMENT_POLL_INTERVAL_MS, deadline - Date.now()),
    ));
  }

  const errorDetail = lastAssignmentError instanceof Error ? `: ${lastAssignmentError.message}` : '';
  throw new Error(`Timed out waiting for Kafka partition assignment for ${topic}${errorDetail}`);
};
