import { describe, it, expect, afterEach, vi } from 'vitest';
import { createSocket } from 'node:dgram';
import { connect, decodePacket, encodeHello, encodePacket } from '../src/miio';

const TOKEN_BYTES = Buffer.from(Array.from({ length: 16 }, (_, i) => i * 0x11));
const OTHER_TOKEN = Buffer.from(TOKEN_BYTES).reverse();
const TOKEN_HEX = TOKEN_BYTES.toString('hex');
const DEVICE_ID = 0x0a0b0c0d;
const STAMP = 1000;
const FAST = { handshakeMs: 100, retryMs: 40, retries: 2 };

const MIIO_0_15_6_VECTORS = {
  hello: '21310020ffffffffffffffffffffffffffffffffffffffffffffffffffffffff',
  requestJson: '{"method":"get_prop","params":["power","bright"],"id":1}',
  request:
    '21310060000000000a0b0c0d000003e8824374f5b9c3a58607e47a7e35c28839749eddf4446fe66227203ff44ecfa90623fbddeda01f7cd112f5e1cb08a217783adc48706f169e071eb443e8612bd0fbcdaff8b3805192b885e1c000b92cfb02',
  replyJson: '{"id":1,"result":["on","75"]}',
  reply:
    '21310040000000000a0b0c0d000003e8e607f00f75b0808afae67871b3e0266d95d444d970e45e453f755f0301fb09fdcdc257f0c252eacaad0f5c2a45c2a1b2',
};
const VECTORS = MIIO_0_15_6_VECTORS;

interface Request {
  id: number;
  method: string;
  params: unknown[];
  raw: string;
  deviceId: number;
  stamp: number;
}

type JsonReply = object;
type RawPayload = string;
type RawDatagram = Buffer;
type Datagram = JsonReply | RawPayload | RawDatagram;

interface LampOptions {
  key?: Buffer;
  answerHello?: boolean;
  answerInfo?: boolean;
  lampStamp?: number;
  handle?: (request: Request) => Datagram[] | Promise<Datagram[]>;
}

interface FakeLamp {
  port: number;
  clientPort: number;
  hellos: number;
  requests: Request[];
  close(): Promise<void>;
}

const lamps: FakeLamp[] = [];

function helloReply(deviceId: number, stamp: number): Buffer {
  const reply = Buffer.from(encodeHello());
  reply.writeUInt32BE(0, 4);
  reply.writeUInt32BE(deviceId, 8);
  reply.writeUInt32BE(stamp, 12);
  return reply;
}

async function fakeLamp({
  key = TOKEN_BYTES,
  answerHello = true,
  answerInfo = true,
  lampStamp = STAMP,
  handle,
}: LampOptions = {}): Promise<FakeLamp> {
  const socket = createSocket('udp4');
  let closed = false;
  const lamp: FakeLamp = {
    port: 0,
    clientPort: 0,
    hellos: 0,
    requests: [],
    close: () => {
      if (closed) return Promise.resolve();
      closed = true;
      return new Promise(resolve => socket.close(() => resolve()));
    },
  };
  const send = (datagram: Datagram, port: number): void => {
    const payload = typeof datagram === 'string' ? datagram : JSON.stringify(datagram);
    const packet = Buffer.isBuffer(datagram)
      ? datagram
      : encodePacket(key, DEVICE_ID, lampStamp, Buffer.from(payload));
    if (!closed) socket.send(packet, port, '127.0.0.1');
  };
  socket.on('message', async (msg, { port }) => {
    lamp.clientPort = port;
    const packet = decodePacket(msg, key);
    if (!packet) return;
    if (packet.payload === null) {
      lamp.hellos++;
      if (answerHello) send(helloReply(DEVICE_ID, lampStamp), port);
      return;
    }
    const raw = packet.payload.toString('utf8');
    const { deviceId, stamp } = packet;
    const request = { ...JSON.parse(raw), raw, deviceId, stamp } as Request;
    lamp.requests.push(request);
    const isInfo = request.method === 'miIO.info';
    const info = answerInfo ? [{ id: request.id, result: { model: 'test' } }] : [];
    const datagrams = isInfo ? info : handle ? await handle(request) : [];
    for (const datagram of datagrams) send(datagram, port);
  });
  await new Promise<void>(resolve => socket.bind(0, '127.0.0.1', resolve));
  lamp.port = socket.address().port;
  lamps.push(lamp);
  return lamp;
}

const udpSockets = (): number =>
  process.getActiveResourcesInfo().filter(name => name === 'UDPWrap').length;

async function until(condition: () => boolean, ms = 1000): Promise<void> {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error('condition not met');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

const open = (lamp: FakeLamp, extra = {}) =>
  connect({ address: '127.0.0.1', port: lamp.port, token: TOKEN_HEX, timings: FAST, ...extra });

afterEach(async () => {
  await Promise.all(lamps.splice(0).map(lamp => lamp.close()));
  await until(() => udpSockets() === 0);
});

describe('packets', () => {
  it('encodes the hello as miio does', () => {
    expect(encodeHello().toString('hex')).toBe(VECTORS.hello);
  });

  it('encodes a request as miio does', () => {
    const packet = encodePacket(TOKEN_BYTES, DEVICE_ID, STAMP, Buffer.from(VECTORS.requestJson));
    expect(packet.toString('hex')).toBe(VECTORS.request);
  });

  it('decodes a reply made by miio', () => {
    const packet = decodePacket(Buffer.from(VECTORS.reply, 'hex'), TOKEN_BYTES);
    expect(packet).toEqual({
      deviceId: DEVICE_ID,
      stamp: STAMP,
      payload: Buffer.from(VECTORS.replyJson),
    });
  });

  it('drops a reply whose checksum does not match', () => {
    const tampered = Buffer.from(VECTORS.reply, 'hex');
    tampered[20] ^= 0x01;
    expect(decodePacket(tampered, TOKEN_BYTES)).toBeNull();
  });

  it('drops a reply made with another key', () => {
    expect(decodePacket(Buffer.from(VECTORS.reply, 'hex'), OTHER_TOKEN)).toBeNull();
  });

  it('drops short and foreign datagrams', () => {
    expect(decodePacket(Buffer.alloc(10), TOKEN_BYTES)).toBeNull();
    expect(decodePacket(Buffer.alloc(40), TOKEN_BYTES)).toBeNull();
  });
});

describe('connect', () => {
  it('serialises a request as miio does', async () => {
    const lamp = await fakeLamp({ handle: ({ id }) => [{ id, result: ['on', '75'] }] });
    const device = await open(lamp);
    await device.call('get_prop', ['power', 'bright']);
    device.destroy();
    const [info, request] = lamp.requests;
    expect(info.method).toBe('miIO.info');
    expect(request.raw).toBe(VECTORS.requestJson.replace('"id":1', `"id":${request.id}`));
    expect(request.deviceId).toBe(DEVICE_ID);
    expect(request.stamp).toBeGreaterThanOrEqual(STAMP);
  });

  it('ignores a hello reply from another sender', async () => {
    const lamp = await fakeLamp({ answerHello: false });
    const rogue = createSocket('udp4');
    const connecting = open(lamp);
    await until(() => lamp.hellos === 1);
    rogue.send(helloReply(DEVICE_ID, STAMP), lamp.clientPort, '127.0.0.1');
    await expect(connecting).rejects.toMatchObject({ code: 'timeout' });
    await new Promise<void>(resolve => rogue.close(() => resolve()));
  });

  it('rejects a key that is not 32 hex characters before sending', async () => {
    const lamp = await fakeLamp();
    await expect(open(lamp, { token: 'test-not-hex' })).rejects.toMatchObject({
      code: 'invalid-token',
    });
    await sleep(20);
    expect(lamp.hellos).toBe(0);
  });

  it('rejects with timeout after one hello to a silent address', async () => {
    const lamp = await fakeLamp({ answerHello: false });
    const baseline = udpSockets();
    await expect(open(lamp)).rejects.toMatchObject({ code: 'timeout' });
    expect(lamp.hellos).toBe(1);
    await until(() => udpSockets() === baseline);
  });

  it('rejects a wrong key and closes its socket', async () => {
    const lamp = await fakeLamp({ key: OTHER_TOKEN });
    const baseline = udpSockets();
    const error = await open(lamp).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'connection-failure' });
    expect((error as Error).message).toMatch(/token/);
    await until(() => udpSockets() === baseline);
  });

  it('closes its socket when the signal aborts', async () => {
    const lamp = await fakeLamp({ answerHello: false });
    const baseline = udpSockets();
    const controller = new AbortController();
    const connecting = open(lamp, {
      signal: controller.signal,
      timings: { ...FAST, handshakeMs: 5000 },
    });
    await until(() => lamp.hellos === 1);
    controller.abort();
    await expect(connecting).rejects.toThrow();
    await until(() => udpSockets() === baseline);
  });

  it('rejects with the abort reason when aborted during the token check', async () => {
    const lamp = await fakeLamp({ answerInfo: false });
    const controller = new AbortController();
    const connecting = open(lamp, { signal: controller.signal });
    await until(() => lamp.requests.length === 1);
    controller.abort();
    await expect(connecting).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('call', () => {
  it('resends with rising ids, then rejects with timeout', async () => {
    const lamp = await fakeLamp({ handle: () => [] });
    const device = await open(lamp);
    await expect(device.call('get_prop', ['power'])).rejects.toMatchObject({ code: 'timeout' });
    device.destroy();
    const ids = lamp.requests.filter(({ method }) => method === 'get_prop').map(({ id }) => id);
    expect(ids).toHaveLength(1 + FAST.retries);
    expect(ids[1] - ids[0]).toBe(100);
    expect(ids[2] - ids[1]).toBe(100);
  });

  it('keeps ids rising across a reconnect to the same address', async () => {
    const lamp = await fakeLamp({ handle: ({ id }) => [{ id, result: ['ok'] }] });
    const first = await open(lamp);
    await first.call('get_prop', ['power']);
    first.destroy();
    const second = await open(lamp);
    await second.call('get_prop', ['power']);
    second.destroy();
    const ids = lamp.requests.map(({ id }) => id);
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('routes concurrent replies to their own calls', async () => {
    const lamp = await fakeLamp({
      handle: async ({ id, params }) => {
        if (params[0] === 'slow') await sleep(20);
        return [{ id, result: params }];
      },
    });
    const device = await open(lamp);
    const results = await Promise.all([
      device.call('get_prop', ['slow']),
      device.call('get_prop', ['fast']),
    ]);
    device.destroy();
    expect(results).toEqual([['slow'], ['fast']]);
  });

  it('rejects with the code and message of a device error', async () => {
    const lamp = await fakeLamp({
      handle: ({ id }) => [{ id, error: { code: -5001, message: 'invalid_arg' } }],
    });
    const device = await open(lamp);
    await expect(device.call('set_power', ['on'])).rejects.toMatchObject({
      code: -5001,
      message: 'invalid_arg',
    });
    device.destroy();
  });

  it('rejects a call whose params cannot be serialised', async () => {
    const lamp = await fakeLamp();
    const device = await open(lamp);
    await expect(device.call('get_prop', [1n])).rejects.toThrow();
    device.destroy();
  });

  it('rejects a reply with neither result nor error', async () => {
    const lamp = await fakeLamp({ handle: ({ id }) => [{ id }] });
    const device = await open(lamp);
    await expect(device.call('get_prop', ['power'])).rejects.toMatchObject({
      code: 'invalid-reply',
    });
    device.destroy();
  });

  it('rejects an error reply whose fields are not text', async () => {
    const odd = { toString: 1 };
    const lamp = await fakeLamp({
      handle: ({ id }) => [{ id, error: { code: odd, message: odd } }],
    });
    const device = await open(lamp);
    await expect(device.call('get_prop', ['power'])).rejects.toMatchObject({
      code: 'device-error',
    });
    device.destroy();
  });

  it('keeps its session when a reply fails the checksum', async () => {
    const lamp = await fakeLamp({
      handle: ({ id, params }) => {
        if (params[0] !== 'first') return [{ id, result: ['ok'] }];
        const tampered = encodePacket(TOKEN_BYTES, DEVICE_ID, 50000, Buffer.from('{}'));
        tampered[20] ^= 0x01;
        return [{ id, result: ['ok'] }, tampered];
      },
    });
    const device = await open(lamp);
    await device.call('get_prop', ['first']);
    await sleep(20);
    await device.call('get_prop', ['second']);
    device.destroy();
    expect(lamp.requests.at(-1)?.stamp).toBeLessThan(50000);
  });

  it('wraps the stamp past 2^32 - 1', async () => {
    const lamp = await fakeLamp({
      lampStamp: 0xffffffff,
      handle: ({ id }) => [{ id, result: ['ok'] }],
    });
    const device = await open(lamp);
    const realNow = Date.now.bind(Date);
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 2000);
    await device.call('get_prop', ['power']);
    clock.mockRestore();
    device.destroy();
    expect(lamp.requests.at(-1)?.stamp).toBe(1);
  });

  it('ignores junk and stray ids before the real reply', async () => {
    const lamp = await fakeLamp({
      handle: ({ id }) => [
        Buffer.alloc(10),
        { id: id + 5000, result: ['stray'] },
        { id, result: ['real'] },
      ],
    });
    const device = await open(lamp);
    await expect(device.call('get_prop', ['power'])).resolves.toEqual(['real']);
    device.destroy();
  });

  it('parses empty array slots and a trailing NUL', async () => {
    const lamp = await fakeLamp({ handle: ({ id }) => [`{"id":${id},"result":[,]}\u0000`] });
    const device = await open(lamp);
    await expect(device.call('get_prop', ['power'])).resolves.toEqual([null, null]);
    device.destroy();
  });

  it('handshakes once for concurrent calls after the session idles out', async () => {
    const lamp = await fakeLamp({ handle: ({ id }) => [{ id, result: ['ok'] }] });
    const device = await open(lamp, { timings: { ...FAST, sessionMs: 30 } });
    await sleep(60);
    await Promise.all([device.call('get_prop', ['power']), device.call('get_prop', ['bright'])]);
    device.destroy();
    expect(lamp.hellos).toBe(2);
  });
});

describe('destroy', () => {
  it('rejects pending calls, stops resends and closes the socket', async () => {
    const lamp = await fakeLamp({ handle: () => [] });
    const baseline = udpSockets();
    const device = await open(lamp);
    const pending = device.call('get_prop', ['power']);
    await until(() => lamp.requests.length === 2);
    device.destroy();
    device.destroy();
    await expect(pending).rejects.toThrow();
    await until(() => udpSockets() === baseline);
    await sleep(FAST.retryMs * 3);
    expect(lamp.requests).toHaveLength(2);
  });
});
