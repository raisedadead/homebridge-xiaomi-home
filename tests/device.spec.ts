import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { YeelinkLightColor3 } from '../src/devices/yeelink.light.color3';
import type { LoggerType } from '../src/types';

vi.mock('../src/miio', () => ({ connect: vi.fn() }));

import { connect } from '../src/miio';

const mockLog: LoggerType = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  log: vi.fn(),
  success: vi.fn(),
} as unknown as LoggerType;

function createMockDevice() {
  return {
    call: vi.fn().mockResolvedValue(['ok']),
    destroy: vi.fn(),
  };
}

describe('BaseDevice', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('connection timeout', () => {
    it('rejects after 10s when connect() hangs', async () => {
      vi.useFakeTimers();

      const handler = (_reason: unknown, _promise: Promise<unknown>) => {};
      process.on('unhandledRejection', handler);

      vi.mocked(connect).mockImplementation(() => new Promise(() => {}));

      const device = new YeelinkLightColor3('192.168.1.100', 'token123', mockLog);
      const connectPromise = device.connect();

      await vi.advanceTimersByTimeAsync(10000);

      await expect(connectPromise).rejects.toThrow('Connection to 192.168.1.100 timed out');
      const [{ signal }] = vi.mocked(connect).mock.calls[0];
      expect(signal?.aborted).toBe(true);

      process.removeListener('unhandledRejection', handler);
    });

    it('connects successfully when connect() resolves in time', async () => {
      const mockDev = createMockDevice();
      vi.mocked(connect).mockResolvedValue(mockDev);

      const device = new YeelinkLightColor3('192.168.1.100', 'token123', mockLog);
      await device.connect();

      expect(device.isConnected()).toBe(true);
    });
  });

  describe('shutdown guard', () => {
    it('rejects calls after disconnect', async () => {
      const mockDev = createMockDevice();
      vi.mocked(connect).mockResolvedValue(mockDev);

      const device = new YeelinkLightColor3('192.168.1.100', 'token123', mockLog);
      await device.connect();

      device.disconnect();

      await expect(device.setPower(true)).rejects.toThrow('Device is shutting down');
    });

    it('destroys device on disconnect', async () => {
      const mockDev = createMockDevice();
      vi.mocked(connect).mockResolvedValue(mockDev);

      const device = new YeelinkLightColor3('192.168.1.100', 'token123', mockLog);
      await device.connect();
      device.disconnect();

      expect(mockDev.destroy).toHaveBeenCalled();
      expect(device.isConnected()).toBe(false);
    });
  });

  describe('reconnect safety', () => {
    it('destroys and nulls device on call failure, then reconnects on next call', async () => {
      const mockDev1 = createMockDevice();
      mockDev1.call.mockRejectedValueOnce(new Error('network error'));
      vi.mocked(connect).mockResolvedValueOnce(mockDev1);

      const device = new YeelinkLightColor3('192.168.1.100', 'token123', mockLog);
      await device.connect();

      await expect(device.setPower(true)).rejects.toThrow('network error');
      expect(mockDev1.destroy).toHaveBeenCalled();

      const mockDev2 = createMockDevice();
      vi.mocked(connect).mockResolvedValueOnce(mockDev2);

      await device.setPower(false);
      expect(mockDev2.call).toHaveBeenCalledWith('set_power', ['off', 'smooth', 500]);
    });
  });

  describe('state parsing', () => {
    it('parses valid device response and updates cachedState', async () => {
      const mockDev = createMockDevice();
      mockDev.call.mockResolvedValueOnce(['on', '75', '4000', '16711680', '180', '50', '1']);
      vi.mocked(connect).mockResolvedValue(mockDev);

      const device = new YeelinkLightColor3('192.168.1.100', 'token123', mockLog);
      await device.connect();
      const state = await device.getState();

      expect(state).toEqual({
        power: true,
        brightness: 75,
        colorTemp: 4000,
        hue: 180,
        saturation: 50,
        colorMode: 'ct',
      });
    });

    it('returns cached state on invalid response', async () => {
      const mockDev = createMockDevice();
      mockDev.call.mockResolvedValueOnce(['on']);
      vi.mocked(connect).mockResolvedValue(mockDev);

      const device = new YeelinkLightColor3('192.168.1.100', 'token123', mockLog);
      await device.connect();
      const state = await device.getState();

      expect(state).toEqual(device.cachedState);
    });
  });
});

describe('YeelightColorDevice HSV debounce', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends a single set_hsv call when setHue and setSaturation are called in rapid succession', async () => {
    const mockDev = createMockDevice();
    vi.mocked(connect).mockResolvedValue(mockDev);

    const device = new YeelinkLightColor3('192.168.1.100', 'token123', mockLog);
    await device.connect();

    const huePromise = device.setHue(180);
    const satPromise = device.setSaturation(80);

    await vi.advanceTimersByTimeAsync(100);

    await Promise.all([huePromise, satPromise]);

    const hsvCalls = mockDev.call.mock.calls.filter(
      (c: [string, (string | number)[]]) => c[0] === 'set_hsv',
    );
    expect(hsvCalls).toHaveLength(1);
    expect(hsvCalls[0]).toEqual(['set_hsv', [180, 80, 'smooth', 500]]);
  });

  it('uses latest values when setHue is called multiple times rapidly', async () => {
    const mockDev = createMockDevice();
    vi.mocked(connect).mockResolvedValue(mockDev);

    const device = new YeelinkLightColor3('192.168.1.100', 'token123', mockLog);
    await device.connect();

    const p1 = device.setHue(100);
    const p2 = device.setHue(200);
    const p3 = device.setHue(300);

    await vi.advanceTimersByTimeAsync(100);

    await Promise.all([p1, p2, p3]);

    const hsvCalls = mockDev.call.mock.calls.filter(
      (c: [string, (string | number)[]]) => c[0] === 'set_hsv',
    );
    expect(hsvCalls).toHaveLength(1);
    expect(hsvCalls[0][1][0]).toBe(300);
  });

  it('restores the cached hue and saturation when set_hsv fails', async () => {
    const mockDev = createMockDevice();
    vi.mocked(connect).mockResolvedValue(mockDev);

    const device = new YeelinkLightColor3('192.168.1.100', 'token123', mockLog);
    await device.connect();
    device.cachedState.hue = 10;
    device.cachedState.saturation = 20;
    mockDev.call.mockRejectedValueOnce(new Error('Call to device timed out'));

    const huePromise = device.setHue(180);
    const satPromise = device.setSaturation(80);
    const settled = Promise.allSettled([huePromise, satPromise]);
    await vi.advanceTimersByTimeAsync(100);
    await settled;

    expect(device.cachedState.hue).toBe(10);
    expect(device.cachedState.saturation).toBe(20);
  });

  it('keeps the last confirmed colour when two overlapping set_hsv calls fail', async () => {
    const mockDev = createMockDevice();
    vi.mocked(connect).mockResolvedValue(mockDev);

    const device = new YeelinkLightColor3('192.168.1.100', 'token123', mockLog);
    await device.connect();
    device.cachedState.hue = 10;
    device.cachedState.saturation = 20;
    const slowFail = () =>
      new Promise((_resolve, reject) =>
        setTimeout(() => reject(new Error('Call to device timed out')), 5000),
      );
    mockDev.call.mockImplementationOnce(slowFail).mockImplementationOnce(slowFail);

    const first = Promise.allSettled([device.setHue(100)]);
    await vi.advanceTimersByTimeAsync(100);
    const second = Promise.allSettled([device.setHue(200)]);
    await vi.advanceTimersByTimeAsync(5100);
    await Promise.all([first, second]);

    expect(device.cachedState.hue).toBe(10);
    expect(device.cachedState.saturation).toBe(20);
  });

  it('stores the sent colour as confirmed after a successful set_hsv', async () => {
    const mockDev = createMockDevice();
    vi.mocked(connect).mockResolvedValue(mockDev);

    const device = new YeelinkLightColor3('192.168.1.100', 'token123', mockLog);
    await device.connect();
    device.cachedState.hue = 10;
    device.cachedState.saturation = 20;

    const ok = device.setHue(100);
    await vi.advanceTimersByTimeAsync(100);
    await ok;
    mockDev.call.mockRejectedValueOnce(new Error('Call to device timed out'));
    const failed = Promise.allSettled([device.setHue(200)]);
    await vi.advanceTimersByTimeAsync(100);
    await failed;

    expect(device.cachedState.hue).toBe(100);
  });

  describe('overlapping set_hsv replies', () => {
    const reply = (ms: number, ok: boolean) => () =>
      new Promise((resolve, reject) =>
        setTimeout(() => (ok ? resolve(['ok']) : reject(new Error('timed out'))), ms),
      );

    const overlap = async (
      first: () => Promise<unknown>,
      second: () => Promise<unknown>,
      third?: () => Promise<unknown>,
    ) => {
      const mockDev = createMockDevice();
      vi.mocked(connect).mockResolvedValue(mockDev);
      const device = new YeelinkLightColor3('192.168.1.100', 'token123', mockLog);
      await device.connect();
      device.cachedState.hue = 10;
      mockDev.call.mockImplementationOnce(first).mockImplementationOnce(second);
      const a = Promise.allSettled([device.setHue(100)]);
      await vi.advanceTimersByTimeAsync(100);
      const b = Promise.allSettled([device.setHue(200)]);
      await vi.advanceTimersByTimeAsync(6000);
      await Promise.all([a, b]);
      if (third) {
        mockDev.call.mockImplementationOnce(third);
        const c = Promise.allSettled([device.setHue(300)]);
        await vi.advanceTimersByTimeAsync(200);
        await c;
      }
      return device.cachedState.hue;
    };

    it('shows the earlier colour when the later write fails first and the earlier one lands', async () => {
      expect(await overlap(reply(5000, true), reply(1000, false))).toBe(100);
    });

    it('keeps the later colour when the earlier write lands after it', async () => {
      expect(await overlap(reply(5000, true), reply(1000, true), reply(10, false))).toBe(200);
    });

    it('a poll that started before a colour write does not undo it', async () => {
      const mockDev = createMockDevice();
      vi.mocked(connect).mockResolvedValue(mockDev);
      const device = new YeelinkLightColor3('192.168.1.100', 'token123', mockLog);
      await device.connect();
      const oldProps = ['on', '50', '4000', '0', '10', '20', '3'];
      mockDev.call
        .mockImplementationOnce(
          () => new Promise(resolve => setTimeout(() => resolve(oldProps), 2000)),
        )
        .mockResolvedValueOnce(['ok']);

      const poll = device.getState();
      await vi.advanceTimersByTimeAsync(10);
      const write = device.setHue(100);
      await vi.advanceTimersByTimeAsync(2000);
      await Promise.all([poll, write]);

      expect(device.cachedState.hue).toBe(100);
    });
  });

  it('a failed colour is not sent again with the next change', async () => {
    const mockDev = createMockDevice();
    vi.mocked(connect).mockResolvedValue(mockDev);

    const device = new YeelinkLightColor3('192.168.1.100', 'token123', mockLog);
    await device.connect();
    device.cachedState.hue = 10;
    device.cachedState.saturation = 20;
    mockDev.call.mockRejectedValueOnce(new Error('Call to device timed out'));

    const failed = Promise.allSettled([device.setHue(100), device.setSaturation(90)]);
    await vi.advanceTimersByTimeAsync(100);
    await failed;
    const ok = device.setSaturation(50);
    await vi.advanceTimersByTimeAsync(100);
    await ok;

    const hsvCalls = mockDev.call.mock.calls.filter(
      (c: [string, (string | number)[]]) => c[0] === 'set_hsv',
    );
    expect(hsvCalls.at(-1)).toEqual(['set_hsv', [10, 50, 'smooth', 500]]);
    expect(device.cachedState.hue).toBe(10);
    expect(device.cachedState.saturation).toBe(50);
  });

  it('a device call that never answers fails after 15 s', async () => {
    const mockDev = createMockDevice();
    vi.mocked(connect).mockResolvedValue(mockDev);

    const device = new YeelinkLightColor3('192.168.1.100', 'token123', mockLog);
    await device.connect();
    mockDev.call.mockImplementationOnce(() => new Promise(() => undefined));

    let outcome = 'pending';
    device.setPower(true).then(
      () => (outcome = 'resolved'),
      (error: Error) => (outcome = error.message),
    );
    await vi.advanceTimersByTimeAsync(14999);
    expect(outcome).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome).toMatch(/timed out/);
    expect(mockDev.destroy).toHaveBeenCalled();
  });

  it('clearPendingUpdates cancels pending HSV flush', async () => {
    const mockDev = createMockDevice();
    vi.mocked(connect).mockResolvedValue(mockDev);

    const device = new YeelinkLightColor3('192.168.1.100', 'token123', mockLog);
    await device.connect();

    device.setHue(180);
    device.clearPendingUpdates();

    await vi.advanceTimersByTimeAsync(200);

    const hsvCalls = mockDev.call.mock.calls.filter(
      (c: [string, (string | number)[]]) => c[0] === 'set_hsv',
    );
    expect(hsvCalls).toHaveLength(0);
  });
});
