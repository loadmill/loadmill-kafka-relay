import { once } from 'events';
import net from 'net';

import type { RedisClient } from '../../src/redis/types';

jest.mock('../../src/log', () => ({
  __esModule: true,
  default: { debug: jest.fn(), error: jest.fn(), info: jest.fn(), warn: jest.fn() },
}));

type FakeRedis = {
  close: () => Promise<void>;
  dropConnections: () => void;
  port: number;
};

// Reads one RESP command (an array of bulk strings) starting at `from`, or returns undefined if the
// input does not hold a whole command yet.
const readCommand = (input: string, from: number): { args: string[]; next: number } | undefined => {
  const headerEnd = input.indexOf('\r\n', from);
  if (headerEnd === -1) {
    return undefined;
  }
  const argc = Number(input.slice(from + 1, headerEnd));
  const args: string[] = [];
  let next = headerEnd + 2;
  for (let i = 0; i < argc; i++) {
    const lengthEnd = input.indexOf('\r\n', next);
    if (lengthEnd === -1) {
      return undefined;
    }
    const length = Number(input.slice(next + 1, lengthEnd));
    const valueStart = lengthEnd + 2;
    if (input.length < valueStart + length + 2) {
      return undefined;
    }
    args.push(input.slice(valueStart, valueStart + length));
    next = valueStart + length + 2;
  }
  return { args, next };
};

// A minimal Redis server: PING gets PONG, every other command gets OK.
const startFakeRedis = async (): Promise<FakeRedis> => {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    let buffered = '';
    socket.on('data', (data) => {
      buffered += data.toString('latin1');
      let command = readCommand(buffered, 0);
      while (command) {
        socket.write(command.args[0].toUpperCase() === 'PING' ? '+PONG\r\n' : '+OK\r\n');
        buffered = buffered.slice(command.next);
        command = readCommand(buffered, 0);
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  const dropConnections = () => sockets.forEach(socket => socket.destroy());
  return {
    close: async () => {
      dropConnections();
      if (server.listening) {
        await new Promise(resolve => server.close(resolve));
      }
    },
    dropConnections,
    port: (server.address() as net.AddressInfo).port,
  };
};

const waitFor = async (condition: () => boolean, timeoutMs = 5000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
};

describe('Redis client after the connection closes', () => {
  let exitSpy: jest.SpyInstance;
  let server: FakeRedis;

  const connect = async (): Promise<RedisClient> => {
    process.env.REDIS_URL = `redis://127.0.0.1:${server.port}`;
    const { getRedisClient } = await import('../../src/redis/redis-client');
    const client = getRedisClient();
    await waitFor(() => client.isReady);
    await expect(client.ping()).resolves.toBe('PONG');
    return client;
  };

  beforeEach(async () => {
    jest.resetModules();
    exitSpy = jest.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    server = await startFakeRedis();
  });

  afterEach(async () => {
    exitSpy.mockRestore();
    delete process.env.REDIS_URL;
    delete process.env.REDIS_CONNECT_RETRIES;
    await server.close();
  });

  it('reconnects and keeps the process running', async () => {
    const client = await connect();

    // Not events.once: it rejects on the 'error' event that the dropped connection emits first.
    const ready = new Promise(resolve => client.once('ready', resolve));
    server.dropConnections();
    await ready;

    await expect(client.ping()).resolves.toBe('PONG');
    expect(client.isOpen).toBe(true);
    expect(exitSpy).not.toHaveBeenCalled();
    await client.disconnect();
  });

  it('exits the process once reconnect retries run out', async () => {
    process.env.REDIS_CONNECT_RETRIES = '2';
    const client = await connect();
    const { default: log } = await import('../../src/log');

    await server.close();
    await waitFor(() => exitSpy.mock.calls.length > 0);

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(client.isOpen).toBe(false);
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ clientType: 'Client' }),
      'Fatal Redis Client Error during connection retries',
    );
  });
});
