
import log from '../../log';
import { ConsumedMessage, SubscribeOptions, SubscribeParams } from '../../types';

import {
  MAX_SUBSCRIBER_EXPIRY_TIME_MS,
  SUBSCRIBER_EXPIRY_CHECK_INTERVAL_MS,
} from './constants';
import { Subscriber, Subscribers } from './subscriber';
import { SkippedMessage } from './undecodable-messages';

export class SubscribersManager {
  protected readonly subscribers: Subscribers = {};
  protected intervalId: NodeJS.Timeout | null = null;

  constructor() {
    this.startDeletingExpiredSubscribers();
  }

  add = (
    { brokers, topic }: SubscribeParams,
    { connectionTimeout, sasl, ssl }: SubscribeOptions,
  ): Subscriber | Promise<Subscriber> => {
    const subscriber = new Subscriber({ brokers, topic }, { connectionTimeout, sasl, ssl });
    this.subscribers[subscriber.id] = subscriber;
    return subscriber;
  };

  get = (id: string): Subscriber => {
    return this.subscribers[id];
  };

  delete = async (id: string): Promise<string | undefined> => {
    const subscriber = this.subscribers[id];
    if (subscriber) {
      const { consumer } = subscriber;
      if (consumer) {
        await consumer.disconnect();
      }
      delete this.subscribers[id];
      return id;
    }
  };

  getActiveSubscribers = (): Subscribers | Promise<Subscribers> => {
    return this.subscribers;
  };

  isSubscriberExists = (id: string): boolean | Promise<boolean> =>{
    return !!this.subscribers[id];
  };

  getMessages = (subscriberId: string): ConsumedMessage[] | Promise<ConsumedMessage[]> => {
    const subscriber = this.get(subscriberId);
    if (subscriber) {
      return subscriber.getMessages();
    }
    return [];
  };

  getSkippedMessages = (subscriberId: string): SkippedMessage[] | Promise<SkippedMessage[]> => {
    const subscriber = this.get(subscriberId);
    if (subscriber) {
      return subscriber.getSkippedMessages();
    }
    return [];
  };

  protected startDeletingExpiredSubscribers = (): void => {
    // Nothing awaits this timer, so a failure here would be an unhandled rejection, which exits the
    // process. In multi-instance mode deleteExpiredSubscribers sends Redis commands, and a Redis
    // connection that closes while one is in flight rejects it. Log the failure; the next run retries.
    this.intervalId = setInterval(() => {
      this.deleteExpiredSubscribers().catch((error) => {
        log.warn({ error }, 'Deleting expired subscribers failed');
      });
    }, SUBSCRIBER_EXPIRY_CHECK_INTERVAL_MS);
  };

  public stopDeletingExpiredSubscribers = (): void => {
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
  };

  protected deleteExpiredSubscribers = async (): Promise<void> => {
    await Promise.all(Object.entries(this.subscribers)
      .map(async ([id, subscriber]) => {
        const { timeOfSubscription, consumer } = subscriber;
        if (this.shouldUnsubscribe(timeOfSubscription)) {
          log.info({ id, timeOfSubscription, topic: subscriber.topic }, 'Unsubscribing expired subscriber');
          if (consumer) {
            await consumer.disconnect();
          }
          delete this.subscribers[id];
        }
      }));
  };

  protected shouldUnsubscribe(timeOfSubscription: number): boolean {
    return Date.now() - timeOfSubscription > MAX_SUBSCRIBER_EXPIRY_TIME_MS;
  }
}
