import { createSocket, RemoteInfo, Socket } from 'node:dgram';
import { createCipheriv, createDecipheriv, createHash } from 'node:crypto';
import { isIP } from 'node:net';

const PORT = 54321;
const HEADER_BYTES = 32;
const MAGIC = 0x2131;
const ID_LIMIT = 10000;
const RESEND_ID_STEP = 100;
const TOKEN_PATTERN = /^[0-9a-fA-F]{32}$/;
const CONTROL_CHARS = /[\x00-\x09\x0B-\x0C\x0E-\x1F\x7F-\x9F]/g;

export interface Timings {
  handshakeMs: number;
  retryMs: number;
  retries: number;
  sessionMs: number;
}

const DEFAULT_TIMINGS: Timings = {
  handshakeMs: 2000,
  retryMs: 2000,
  retries: 5,
  sessionMs: 120000,
};

export interface ConnectOptions {
  address: string;
  token: string;
  port?: number;
  signal?: AbortSignal;
  timings?: Partial<Timings>;
}

export interface Packet {
  deviceId: number;
  stamp: number;
  payload: Buffer | null;
}

export interface MiioDevice {
  call(method: string, params: unknown[]): Promise<unknown>;
  destroy(): void;
}

export class MiioError extends Error {
  constructor(
    message: string,
    readonly code: string | number,
  ) {
    super(message);
    this.name = 'MiioError';
  }
}

interface Reply {
  id: number;
  result?: unknown;
  error?: { code?: number | string; message?: string };
}

interface Pending {
  resolve(value: unknown): void;
  reject(error: unknown): void;
}

const lastIds = new Map<string, number>();

const md5 = (...parts: Buffer[]): Buffer =>
  parts.reduce((hash, part) => hash.update(part), createHash('md5')).digest();

function cipherKeys(token: Buffer): { key: Buffer; iv: Buffer } {
  const key = md5(token);
  return { key, iv: md5(key, token) };
}

export function encodeHello(): Buffer {
  const packet = Buffer.alloc(HEADER_BYTES, 0xff);
  packet.writeUInt16BE(MAGIC, 0);
  packet.writeUInt16BE(HEADER_BYTES, 2);
  return packet;
}

export function encodePacket(
  token: Buffer,
  deviceId: number,
  stamp: number,
  payload: Buffer,
): Buffer {
  const { key, iv } = cipherKeys(token);
  const cipher = createCipheriv('aes-128-cbc', key, iv);
  const body = Buffer.concat([cipher.update(payload), cipher.final()]);
  const header = Buffer.alloc(HEADER_BYTES);
  header.writeUInt16BE(MAGIC, 0);
  header.writeUInt16BE(HEADER_BYTES + body.length, 2);
  header.writeUInt32BE(deviceId, 8);
  header.writeUInt32BE(stamp, 12);
  md5(header.subarray(0, 16), token, body).copy(header, 16);
  return Buffer.concat([header, body]);
}

export function decodePacket(packet: Buffer, token: Buffer): Packet | null {
  if (packet.length < HEADER_BYTES || packet.readUInt16BE(0) !== MAGIC) {
    return null;
  }
  const deviceId = packet.readUInt32BE(8);
  const stamp = packet.readUInt32BE(12);
  const body = packet.subarray(HEADER_BYTES);
  if (body.length === 0) {
    return { deviceId, stamp, payload: null };
  }
  if (!md5(packet.subarray(0, 16), token, body).equals(packet.subarray(16, HEADER_BYTES))) {
    return null;
  }
  try {
    const { key, iv } = cipherKeys(token);
    const decipher = createDecipheriv('aes-128-cbc', key, iv);
    return { deviceId, stamp, payload: Buffer.concat([decipher.update(body), decipher.final()]) };
  } catch {
    return null;
  }
}

function parseReply(payload: Buffer): Reply | null {
  const end = payload[payload.length - 1] === 0 ? payload.length - 1 : payload.length;
  const text = payload.subarray(0, end).toString('utf8').replace(CONTROL_CHARS, '');
  for (const candidate of [text, text.replace('[,]', '[null,null]')]) {
    try {
      const reply: unknown = JSON.parse(candidate);
      if (typeof reply === 'object' && reply !== null && typeof (reply as Reply).id === 'number') {
        return reply as Reply;
      }
      return null;
    } catch {
      continue;
    }
  }
  return null;
}

class Connection implements MiioDevice {
  private readonly socket: Socket = createSocket('udp4');
  private readonly idKey: string;
  private readonly pending = new Map<number, Pending>();
  private readonly timers = new Set<NodeJS.Timeout>();
  private deviceId = 0;
  private stamp = 0;
  private stampAt = 0;
  private handshaking: Promise<void> | null = null;
  private hello: Pending | null = null;
  private destroyed = false;

  constructor(
    private readonly address: string,
    private readonly port: number,
    private readonly token: Buffer,
    private readonly timings: Timings,
  ) {
    this.idKey = `${address}:${port}`;
    this.socket.on('message', (message, remote) => this.receive(message, remote));
    this.socket.on('error', error => this.close(error));
  }

  handshake(): Promise<void> {
    if (this.destroyed) {
      return Promise.reject(new MiioError('Device is destroyed', 'destroyed'));
    }
    if (this.stampAt !== 0 && Date.now() - this.stampAt <= this.timings.sessionMs) {
      return Promise.resolve();
    }
    this.handshaking ??= new Promise<void>((resolve, reject) => {
      const timer = this.schedule(() => {
        this.hello = null;
        reject(new MiioError('Could not connect to device, handshake timeout', 'timeout'));
      }, this.timings.handshakeMs);
      this.hello = {
        resolve: () => {
          this.clear(timer);
          resolve();
        },
        reject: error => {
          this.clear(timer);
          reject(error);
        },
      };
      this.send(encodeHello());
    }).finally(() => {
      this.handshaking = null;
    });
    return this.handshaking;
  }

  call(method: string, params: unknown[]): Promise<unknown> {
    if (this.destroyed) {
      return Promise.reject(new MiioError('Device is destroyed', 'destroyed'));
    }
    return new Promise((resolve, reject) => {
      let id = 0;
      let sendsLeft = 1 + this.timings.retries;
      let timer: NodeJS.Timeout | undefined;
      let settled = false;
      const settle = (): void => {
        settled = true;
        this.pending.delete(id);
        if (timer) this.clear(timer);
      };
      const entry: Pending = {
        resolve: value => {
          settle();
          resolve(value);
        },
        reject: error => {
          settle();
          reject(error);
        },
      };
      const attempt = async (): Promise<void> => {
        if (settled) return;
        if (sendsLeft-- === 0) {
          entry.reject(new MiioError('Call to device timed out', 'timeout'));
          return;
        }
        try {
          await this.handshake();
        } catch (error) {
          if (error instanceof MiioError && error.code === 'timeout') {
            return attempt();
          }
          entry.reject(error);
          return;
        }
        if (settled) return;
        if (this.destroyed) {
          entry.reject(new MiioError('Device is destroyed', 'destroyed'));
          return;
        }
        this.pending.delete(id);
        id = this.nextId(id !== 0);
        this.pending.set(id, entry);
        const payload = Buffer.from(JSON.stringify({ method, params, id }), 'utf8');
        this.send(encodePacket(this.token, this.deviceId, this.currentStamp(), payload));
        timer = this.schedule(run, this.timings.retryMs);
      };
      const run = (): void => {
        attempt().catch(error => entry.reject(error));
      };
      run();
    });
  }

  destroy(): void {
    this.close(new MiioError('Device is destroyed', 'destroyed'));
  }

  close(reason: unknown): void {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.hello?.reject(reason);
    this.hello = null;
    for (const entry of [...this.pending.values()]) entry.reject(reason);
    this.pending.clear();
    this.socket.close();
  }

  private receive(message: Buffer, { address, port }: RemoteInfo): void {
    if (isIP(this.address) && (address !== this.address || port !== this.port)) return;
    try {
      this.handle(message);
    } catch {
      return;
    }
  }

  private handle(message: Buffer): void {
    const packet = decodePacket(message, this.token);
    if (!packet) return;
    if (packet.payload === null) {
      if (!this.hello) return;
      this.updateSession(packet);
      const { resolve } = this.hello;
      this.hello = null;
      resolve(undefined);
      return;
    }
    this.updateSession(packet);
    const reply = parseReply(packet.payload);
    const entry = reply && this.pending.get(reply.id);
    if (!reply || !entry) return;
    if ('result' in reply) {
      entry.resolve(reply.result);
    } else if (reply.error) {
      const { code, message } = reply.error;
      const safeCode = typeof code === 'number' || typeof code === 'string' ? code : 'device-error';
      const text = typeof message === 'string' && message ? message : `Device error ${safeCode}`;
      entry.reject(new MiioError(text, safeCode));
    } else {
      entry.reject(new MiioError('Reply has neither result nor error', 'invalid-reply'));
    }
  }

  private updateSession({ deviceId, stamp }: Packet): void {
    this.deviceId = deviceId;
    if (stamp > 0) {
      this.stamp = stamp;
      this.stampAt = Date.now();
    }
  }

  private currentStamp(): number {
    if (this.stampAt === 0) return this.stamp;
    return (this.stamp + Math.floor(Math.max(0, Date.now() - this.stampAt) / 1000)) >>> 0;
  }

  private nextId(resend: boolean): number {
    const last = lastIds.get(this.idKey) ?? 0;
    const next = last + (resend ? RESEND_ID_STEP : 1);
    const id = next >= ID_LIMIT ? 1 : next;
    lastIds.set(this.idKey, id);
    return id;
  }

  private send(packet: Buffer): void {
    if (this.destroyed) return;
    this.socket.send(packet, this.port, this.address, error => {
      if (error) this.close(error);
    });
  }

  private schedule(callback: () => void, ms: number): NodeJS.Timeout {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      callback();
    }, ms);
    this.timers.add(timer);
    return timer;
  }

  private clear(timer: NodeJS.Timeout): void {
    clearTimeout(timer);
    this.timers.delete(timer);
  }
}

export async function connect({
  address,
  token,
  port = PORT,
  signal,
  timings,
}: ConnectOptions): Promise<MiioDevice> {
  if (!TOKEN_PATTERN.test(token)) {
    throw new MiioError('Token must be 32 hex characters', 'invalid-token');
  }
  signal?.throwIfAborted();
  const device = new Connection(address, port, Buffer.from(token, 'hex'), {
    ...DEFAULT_TIMINGS,
    ...timings,
  });
  const abort = (): void => device.close(signal?.reason);
  signal?.addEventListener('abort', abort, { once: true });
  try {
    await device.handshake();
    try {
      await device.call('miIO.info', []);
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new MiioError(
        'Could not connect to device, token might be wrong',
        'connection-failure',
      );
    }
    return device;
  } catch (error) {
    device.destroy();
    throw error;
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}
