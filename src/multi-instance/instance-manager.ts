import { takeOverSubscribers } from '../kafka/subscribers';
import { stopAllTopicConsumers } from '../kafka/subscribers/topic-consumers-manager';
import log from '../log';
import {
  getRedisClient,
  getRedisSubscriberClient,
} from '../redis/redis-client';

import { SHUTDOWN_CHANNEL } from './redis-channels';
import { instancesPrefixKey } from './redis-keys';
import { thisRelayInstanceId } from './relay-instance-id';

export const subscribeToShutdownAnnouncement = async (): Promise<void> => {
  await getRedisSubscriberClient().subscribe(
    SHUTDOWN_CHANNEL,
    handleShutdownAnnouncement,
  );
};

const handleShutdownAnnouncement = async <T extends string>(message: T) => {
  const { from, to } = JSON.parse(message) as { from: string; to: string };
  if (to === thisRelayInstanceId) {
    log.info({ from, to }, 'Received shutdown announcement');
    try {
      await takeOverSubscribers(from);
    } catch (error) {
      // The Redis client does not handle a rejected listener: catch it so it cannot exit the process.
      log.error({ error, from, to }, 'Taking over subscribers failed');
    }
  }
};

export const registerInstance = async (): Promise<void> => {
  await getRedisClient().zAdd(instancesPrefixKey, { score: Date.now(), value: thisRelayInstanceId });
  log.info({ thisRelayInstanceId }, 'Registered Instance');
};

export const onShutdown = async (): Promise<void> => {
  log.info('Starting shutdown process');
  await unregisterInstance();
  // Leave Kafka groups before the next relay tries to claim their partitions.
  await stopAllTopicConsumers();
  await announceShutdown();
  await cleanupOnShutdown();
  log.info('Completed shutdown process');
};

const unregisterInstance = async (): Promise<void> => {
  await getRedisClient().zRem(instancesPrefixKey, thisRelayInstanceId);
  log.info({ thisRelayInstanceId }, 'Unregistered Instance');
};

const announceShutdown = async (): Promise<void> => {
  log.info({ thisRelayInstanceId }, 'Announcing shutdown');
  log.info('Selecting random other relay instance');
  const selectedInstance = await selectRandomInstance();
  if (!selectedInstance) {
    log.info('No other relay instance found');
    return;
  }
  log.info({ selectedInstance }, 'Announcing shutdown to selected instance');
  await getRedisClient().publish(SHUTDOWN_CHANNEL, JSON.stringify({ from: thisRelayInstanceId, to: selectedInstance }));
};

const selectRandomInstance = async (): Promise<string | undefined> => {
  const instances = await getRedisClient().zRange(instancesPrefixKey, 0, -1);
  log.info({ instances }, 'Available relay instances');
  const otherInstances = instances.filter(id => id !== thisRelayInstanceId);
  if (otherInstances.length > 0) {
    const randomIndex = Math.floor(Math.random() * otherInstances.length);
    return otherInstances[randomIndex];
  }
};

const cleanupOnShutdown = async (): Promise<void> => {
  await getRedisSubscriberClient().unsubscribe(SHUTDOWN_CHANNEL);
  log.info(`Unsubscribed redis subscriber client from ${SHUTDOWN_CHANNEL}`);
  await getRedisSubscriberClient().disconnect();
  log.info('Disconnected redis subscriber client');
  await getRedisClient().disconnect();
  log.info('Disconnected redis client');
};
