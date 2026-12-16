import log from '../log';

import {
  onShutdown,
  registerInstance,
  subscribeToShutdownAnnouncement,
} from './instance-manager';
import { isMultiInstance } from './is-multi-instance';
import { thisRelayInstanceId } from './relay-instance-id';

const initializeMultiInstance = async (): Promise<void> => {
  log.info({ thisRelayInstanceId }, 'Initialized instance');
  await subscribeToShutdownAnnouncement();
  await registerInstance();
};

export {
  isMultiInstance,
  initializeMultiInstance,
  onShutdown,
  thisRelayInstanceId,
};
