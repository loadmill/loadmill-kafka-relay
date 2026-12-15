import log from '../../log';
import { thisRelayInstanceId } from '../../multi-instance';
import {
  getRedisClient,
  getRedisSubscriberClient,
} from '../../redis/redis-client';
import { RedisClient } from '../../redis/types';
import {
  ConsumedMessage,
  SubscribeOptions,
  SubscribeParams,
} from '../../types';

import { MAX_SUBSCRIBER_TTL_SECONDS } from './constants';
import { getMessagesFromRedis } from './messages';
import { DELETE_SUBSCRIBER_CHANNEL } from './redis-channels';
import { toSubscriberKey } from './redis-keys';
import { RedisSubscriber, RedisSubscribers } from './redis-subscriber';
import { SerializedRedisSubscriber } from './serialized-subscriber';
import { SubscribersManager } from './subscribers-manager';
import { ensureTopicConsumerRunning } from './topic-consumers-manager';
import { getSkippedMessagesFromRedis, SkippedMessage } from './undecodable-messages';

/**
 * Manages Kafka subscribers using Redis as a data store.
 * Supports multiple instances of this Kafka Relay App.
 */
export class RedisSubscribersManager extends SubscribersManager {
  protected readonly subscribers: RedisSubscribers = {};
  private readonly redisClient: RedisClient = getRedisClient();
  private readonly redisSubscriberClient: RedisClient = getRedisSubscriberClient();

  constructor() {
    // The base constructor already starts the expired-subscriber timer, and that timer calls this
    // class's deleteExpiredSubscribers. Starting a second timer here ran the cleanup twice per interval.
    super();
    void this.subscribeToDeleteSubscriber();
  }

  protected deleteExpiredSubscribers = async (): Promise<void> => {
    // Take the snapshot before the lookup, so a subscriber added while KEYS is in flight is not removed.
    // An empty result removes every local subscriber in the snapshot: Redis has no key for any of them,
    // for example when a delete reached Redis but its reply was lost.
    const localSubscribers = Object.entries(this.subscribers);
    const activeSubscribersIds = await this.getAllSubscribersIdsFromRedis(thisRelayInstanceId);
    await Promise.all(localSubscribers.map(async ([id, subscriber]) => {
      if (!activeSubscribersIds.includes(id)) {
        const { timeOfSubscription } = subscriber;
        log.info({ id, timeOfSubscription, topic: subscriber.topic }, 'Unsubscribing expired subscriber');
        await this.deleteInMemorySubscriber(id);
      }
    }));
  };

  private getAllSubscribersIdsFromRedis = async (relayInstanceId: string): Promise<string[]> => {
    const keys = await this.getAllSubscribersKeysFromRedis(relayInstanceId);
    return this.extractSubscriberIdsFromKeys(keys);
  };

  private getAllSubscribersKeysFromRedis = async (relayInstanceId: string): Promise<string[]> => {
    return await this.redisClient.keys(toSubscriberKey('*', relayInstanceId));
  };

  private extractSubscriberIdsFromKeys = (keys: string[]) => {
    const subscriberIds = keys.map(key => {
      const match = key.match(/subscribers:([^:]+)/);
      return match ? match[1] : null;
    }).filter(id => id !== null);
    return Array.from(new Set(subscriberIds)) as string[];
  };

  private async deleteInMemorySubscriber(id: string) {
    const subscriber = this.subscribers[id];
    if (subscriber) {
      const { consumer } = subscriber;
      try {
        if (consumer) {
          await consumer.disconnect();
        }
      } catch (error) {
        log.debug({ error, id }, 'Ignoring consumer disconnect error');
      }
      delete this.subscribers[id];
    }
  }

  private subscribeToDeleteSubscriber = async () => {
    await this.redisSubscriberClient.subscribe(DELETE_SUBSCRIBER_CHANNEL, async (subscriberId) => {
      if (this.isLocalSubscriberExists(subscriberId)) {
        log.info({ subscriberId }, 'Deleting local subscriber');
        try {
          await this.deleteSubscriber(subscriberId);
        } catch (error) {
          // The Redis client does not handle a rejected listener: catch it so it cannot exit the process.
          log.warn({ error, subscriberId }, 'Deleting local subscriber failed');
        }
      }
    });
  };

  private isLocalSubscriberExists = (id: string): boolean => {
    return !!this.subscribers[id];
  };

  private async deleteSubscriber(id: string): Promise<void> {
    // Delete from Redis first. If that fails, the local entry stays, so this instance still owns the
    // subscriber and handles a retried unsubscribe (directly, or through DELETE_SUBSCRIBER_CHANNEL).
    await this.deleteSubscriberFromRedis(id);
    await this.deleteInMemorySubscriber(id);
  }

  private deleteSubscriberFromRedis = async (
    subscriberId: string,
    relayInstanceId: string = thisRelayInstanceId,
  ): Promise<void> => {
    log.debug({ relayInstanceId, subscriberId }, 'Deleting subscriber from Redis');
    await this.redisClient.multi()
      .del(toSubscriberKey(subscriberId, relayInstanceId))
      .exec();
  };

  add = async (
    { brokers, topic }: SubscribeParams,
    { connectionTimeout, sasl, ssl }: SubscribeOptions,
  ): Promise<RedisSubscriber> => {
    const subscriber = new RedisSubscriber(
      { brokers, topic },
      { connectionTimeout, sasl, ssl },
    );

    await this.addSubscriberToRedis(subscriber);

    return subscriber;
  };

  private addSubscriberToRedis = async (subscriber: RedisSubscriber) => {
    const { id, instanceId, kafkaConfig, timeOfSubscription, topic } = subscriber;
    log.debug({ id, topic }, 'Adding subscriber to Redis');
    const serializedSubscriber = JSON.stringify({
      id,
      instanceId,
      kafkaConfig,
      timeOfSubscription,
      topic,
    });
    const key = toSubscriberKey(id);
    try {
      await this.redisClient.set(key, serializedSubscriber, { EX: MAX_SUBSCRIBER_TTL_SECONDS });
    } catch (error) {
      // The SET may have reached Redis with only its reply lost. If the key holds this exact value, the
      // write happened, and this instance must own the subscriber so that an unsubscribe reaches it.
      if (!(await this.isStoredInRedis(key, serializedSubscriber))) {
        throw error;
      }
      log.warn({ error, id }, 'Redis SET failed but the subscriber key is stored, continuing');
    }
    // Register locally only once Redis has the key, so a failed write leaves no local subscriber without one.
    this.subscribers[id] = subscriber;
  };

  private isStoredInRedis = async (key: string, value: string): Promise<boolean> => {
    try {
      return (await this.redisClient.get(key)) === value;
    } catch {
      return false;
    }
  };

  get = (id: string): RedisSubscriber => {
    return this.subscribers[id];
  };

  delete = async (id: string): Promise<string | undefined> => {
    if (this.isLocalSubscriberExists(id)) {
      await this.deleteSubscriber(id);
    } else {
      await this.publishDeleteSubscriberEvent(id);
    }
    return id;
  };

  private publishDeleteSubscriberEvent = async (subscriberId: string): Promise<void> => {
    await this.redisClient.publish(DELETE_SUBSCRIBER_CHANNEL, subscriberId);
  };

  isSubscriberExists = async (id: string): Promise<boolean> => {
    return (
      this.isLocalSubscriberExists(id) ||
      await this.isRedisSubscriberExists(id)
    );
  };

  private isRedisSubscriberExists = async (id: string): Promise<boolean> => {
    const allActiveSubscribers = await this.getAllSubscribersIdsFromRedis('*');
    return allActiveSubscribers.includes(id);
  };

  getMessages = async (subscriberId: string): Promise<ConsumedMessage[]> => {
    const localSubscriber = this.subscribers[subscriberId];
    if (localSubscriber) {
      await ensureTopicConsumerRunning(
        { brokers: localSubscriber.kafkaConfig.brokers, topic: localSubscriber.topic },
        {
          connectionTimeout: localSubscriber.kafkaConfig.connectionTimeout,
          sasl: localSubscriber.kafkaConfig.sasl,
          ssl: localSubscriber.kafkaConfig.ssl,
        },
      );
      return await getMessagesFromRedis(localSubscriber.topic);
    }

    const redisSubscriber = await this.getSubscriberFromRedis(subscriberId);
    if (!redisSubscriber) {
      return [];
    }

    const { kafkaConfig, topic } = redisSubscriber;
    const { brokers, connectionTimeout, sasl, ssl } = kafkaConfig;
    await ensureTopicConsumerRunning(
      { brokers, topic },
      { connectionTimeout, sasl, ssl },
    );
    return await getMessagesFromRedis(topic);
  };

  // The skipped messages live per topic, like the messages, so any instance can answer for any subscriber.
  getSkippedMessages = async (subscriberId: string): Promise<SkippedMessage[]> => {
    const topic = this.subscribers[subscriberId]?.topic ?? (await this.getSubscriberFromRedis(subscriberId))?.topic;
    return topic ? await getSkippedMessagesFromRedis(topic) : [];
  };

  private getSubscriberFromRedis = async (subscriberId: string): Promise<SerializedRedisSubscriber | undefined> => {
    const keys = await this.redisClient.keys(toSubscriberKey(subscriberId, '*'));
    if (keys.length === 0) {
      return;
    }
    const instanceId = keys[0].split(':')[1];
    const serialized = await this.redisClient.get(toSubscriberKey(subscriberId, instanceId));
    if (!serialized) {
      return;
    }
    return JSON.parse(serialized) as SerializedRedisSubscriber;
  };

  getLocalSubscribers = (): RedisSubscribers => {
    return this.subscribers;
  };

  getActiveSubscribers = async (): Promise<RedisSubscribers> => {
    const localSubscribers = this.subscribers;
    const nonLocalSubscriberIds = await this.getNonLocalSubscriberIds(localSubscribers);
    const redisSubscribers = await this.recreateSubscribersFromRedis(nonLocalSubscriberIds);
    return { ...localSubscribers, ...redisSubscribers };
  };

  private getNonLocalSubscriberIds = async (localSubscribers: RedisSubscribers): Promise<string[]> => {
    const localSubscriberIds = Object.keys(localSubscribers);
    const allRedisSubscribersIds = await this.getAllSubscribersIdsFromRedis('*');
    return allRedisSubscribersIds.filter(id => !localSubscriberIds.includes(id));
  };

  private recreateSubscribersFromRedis = async (nonLocalSubscriberIds: string[]): Promise<RedisSubscribers> => {
    const subscribersInstancesMap = await this.getSubscribersInstancesMap();
    const redisSubscribersArr = await Promise.all(
      nonLocalSubscriberIds.map(async (id) => {
        const instanceId = subscribersInstancesMap[id];
        return await this.recreateSubscriberFromRedis(id, instanceId, true);
      }),
    );
    const filteredRedisSubscribersArr = redisSubscribersArr.filter(subscriber => subscriber !== undefined) as RedisSubscriber[];
    return filteredRedisSubscribersArr.reduce((acc, subscriber) => {
      acc[subscriber.id] = subscriber;
      return acc;
    }, {} as RedisSubscribers);
  };

  private getSubscribersInstancesMap = async (): Promise<{ [subscriberId: string]: instanceId }> => {
    const redisSubscriberKeys = await this.getAllSubscribersKeysFromRedis('*');
    const subscribersInstancesMap = redisSubscriberKeys.reduce((acc, key) => {
      const subscriberId = key.split(':')[3];
      const instanceId = key.split(':')[1];
      acc[subscriberId] = instanceId;
      return acc;
    }, {} as { [subscriberId: string]: string });
    return subscribersInstancesMap;
  };

  private recreateSubscriberFromRedis = async (
    subscriberId: string,
    relayInstanceId: string,
    debug?: true,
  ): Promise<RedisSubscriber | undefined> => {
    log.debug({ subscriberId }, 'Getting subscriber from Redis');
    const serializedSubscriber = await this.redisClient.get(toSubscriberKey(subscriberId, relayInstanceId));
    if (serializedSubscriber) {
      log.debug({ subscriberId }, 'Recreating subscriber from Redis');
      const {
        instanceId,
        kafkaConfig,
        timeOfSubscription,
        topic,
      } = JSON.parse(serializedSubscriber) as SerializedRedisSubscriber;
      const { brokers, connectionTimeout, sasl, ssl } = kafkaConfig;
      const subscriber = new RedisSubscriber(
        { brokers, topic },
        { connectionTimeout, sasl, ssl },
        {
          debugParams: debug && { instanceId },
          takeOverParams: { id: subscriberId, timeOfSubscription },
        },
      );
      return subscriber;
    }
  };

  takeOverSubscribers = async (fromInstanceId: string): Promise<void> => {
    log.info({ fromInstanceId, thisRelayInstanceId }, 'Taking over subscribers');
    const subscriberIds = await this.getAllSubscribersIdsFromRedis(fromInstanceId);
    log.info({ subscriberIds }, 'Subscribers to take over');
    await Promise.all(subscriberIds.map(async (id) => {
      const subscriber = await this.recreateSubscriberFromRedis(id, fromInstanceId);
      if (subscriber) {
        await this.addSubscriberToRedis(subscriber);
        await subscriber.subscribe();
      }
      await this.deleteSubscriberFromRedis(id, fromInstanceId);
    }));
  };
}

type instanceId = string;
