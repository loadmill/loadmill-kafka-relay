const mockClose = jest.fn();
const mockCloseAllConnections = jest.fn();
const mockRegisterInstance = jest.fn();
const mockShutdown = jest.fn();

jest.mock('../src/diagnostics/crash-log');
jest.mock('../src/diagnostics/periodic-diagnostics', () => ({ initPeriodicDiagnosticsLogger: jest.fn() }));
jest.mock('../src/kafka/schema-registry', () => ({ handleKafkaRegistryEnvVars: jest.fn() }));
jest.mock('../src/log', () => ({ error: jest.fn(), info: jest.fn() }));
jest.mock('../src/multi-instance/instance-manager', () => ({
  onShutdown: mockShutdown,
  registerInstance: mockRegisterInstance,
  subscribeToShutdownAnnouncement: jest.fn(),
}));
jest.mock('../src/multi-instance/is-multi-instance', () => ({ isMultiInstance: () => true }));
jest.mock('../src/router', () => ({
  app: { close: mockClose, server: { closeAllConnections: mockCloseAllConnections } },
}));

beforeEach(() => {
  jest.resetModules();
  jest.useFakeTimers();
  jest.spyOn(process, 'exit').mockImplementation(() => undefined as never);
  mockClose.mockResolvedValue(undefined);
});

afterEach(() => {
  process.removeAllListeners('SIGTERM');
  process.removeAllListeners('SIGINT');
  jest.useRealTimers();
  jest.restoreAllMocks();
  jest.resetAllMocks();
});

it('drains HTTP requests, hands over once, then exits even on repeated signals', async () => {
  mockClose.mockImplementation(() => new Promise(resolve => setTimeout(resolve, 100)));
  mockShutdown.mockImplementation(() => new Promise(resolve => setTimeout(resolve, 200)));
  await import('../src/on-start-app');

  process.emit('SIGTERM', 'SIGTERM');
  process.emit('SIGINT', 'SIGINT');
  await jest.advanceTimersByTimeAsync(99);
  expect(mockClose).toHaveBeenCalledTimes(1);
  expect(mockShutdown).not.toHaveBeenCalled();

  await jest.advanceTimersByTimeAsync(1);
  expect(mockShutdown).toHaveBeenCalledTimes(1);
  expect(process.exit).not.toHaveBeenCalled();

  await jest.advanceTimersByTimeAsync(5000);
  expect(mockCloseAllConnections).not.toHaveBeenCalled();
  expect(process.exit).toHaveBeenCalledTimes(1);
  expect(process.exit).toHaveBeenCalledWith(0);
});

it('closes lingering connections after three seconds and keeps the original shutdown deadline', async () => {
  mockClose.mockReturnValue(new Promise(resolve => {
    mockCloseAllConnections.mockImplementation(resolve);
  }));
  mockShutdown.mockReturnValue(new Promise(() => {}));
  await import('../src/on-start-app');

  process.emit('SIGINT', 'SIGINT');
  await jest.advanceTimersByTimeAsync(2999);
  expect(mockCloseAllConnections).not.toHaveBeenCalled();
  await jest.advanceTimersByTimeAsync(1);
  expect(mockCloseAllConnections).toHaveBeenCalledTimes(1);
  expect(mockShutdown).toHaveBeenCalledTimes(1);

  await jest.advanceTimersByTimeAsync(1999);
  expect(process.exit).not.toHaveBeenCalled();
  await jest.advanceTimersByTimeAsync(1);
  expect(process.exit).toHaveBeenCalledWith(1);
});

it('exits after five seconds if Redis registration is still pending', async () => {
  mockRegisterInstance.mockReturnValue(new Promise(() => {}));
  await import('../src/on-start-app');

  process.emit('SIGTERM', 'SIGTERM');
  await jest.advanceTimersByTimeAsync(5000);
  expect(mockClose).toHaveBeenCalledTimes(1);
  expect(mockShutdown).not.toHaveBeenCalled();
  expect(process.exit).toHaveBeenCalledWith(1);
});
