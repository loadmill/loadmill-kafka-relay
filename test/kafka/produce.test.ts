import { produceMessage } from '../../src/kafka/produce';
import { encode } from '../../src/kafka/schema-registry';

const mockProducer = {
  connect: jest.fn(),
  disconnect: jest.fn(),
  send: jest.fn(),
};

jest.mock('../../src/types/kafkajs-confluent', () => ({
  Kafka: jest.fn(() => ({ producer: () => mockProducer })),
}));
jest.mock('../../src/kafka/schema-registry', () => ({ encode: jest.fn() }));

const params = { brokers: ['kafka:9092'], message: { headers: {}, value: 'data' }, topic: 'orders' };
const options = { encode: { value: { subject: 'orders' } } };

beforeEach(() => {
  jest.clearAllMocks();
  mockProducer.send.mockResolvedValue([{ offset: '42' }]);
});

it('skips the send if the client disconnects while connecting to Kafka', async () => {
  let disconnected = false;
  mockProducer.connect.mockImplementationOnce(async () => {
    disconnected = true;
  });

  await produceMessage(params, options, () => disconnected);

  expect(encode).not.toHaveBeenCalled();
  expect(mockProducer.send).not.toHaveBeenCalled();
  expect(mockProducer.disconnect).toHaveBeenCalledTimes(1);
});

it('checks for disconnects after encoding the message', async () => {
  let disconnected = false;
  jest.mocked(encode).mockImplementationOnce(async () => {
    disconnected = true;
    return Buffer.from('encoded');
  });

  await produceMessage(params, options, () => disconnected);

  expect(mockProducer.send).not.toHaveBeenCalled();
  expect(mockProducer.disconnect).toHaveBeenCalledTimes(1);
});

it('returns the Kafka metadata when the client is still connected', async () => {
  await expect(produceMessage(params, {}, () => false)).resolves.toEqual({ offset: '42' });
  expect(mockProducer.send).toHaveBeenCalledTimes(1);
  expect(mockProducer.disconnect).toHaveBeenCalledTimes(1);
});
