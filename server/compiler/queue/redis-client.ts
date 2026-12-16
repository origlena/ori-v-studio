import fs from 'node:fs';
import net from 'node:net';
import tls from 'node:tls';

export type RedisPrimitive = string | number | null;
export type RedisReply = RedisPrimitive | RedisReply[];

export const MAX_RESP_BULK_BYTES = 32 * 1024 * 1024;
export const MAX_RESP_RX_BUFFER_BYTES = 32 * 1024 * 1024;
export const MAX_REDIS_PENDING_REQUESTS = 1000;

export interface RedisConnectionOptions {
  url: string;
  connectTimeoutMs?: number;
  commandTimeoutMs?: number;
  tlsCaPath?: string;
  rejectUnauthorized?: boolean;
}

export interface RedisClientLike {
  readonly connected: boolean;
  connect(): Promise<void>;
  close(): Promise<void>;
  command(args: Array<string | number | Buffer>): Promise<RedisReply>;
  ping(): Promise<string>;
  get(key: string): Promise<string | null>;
  set(
    key: string,
    value: string,
    options?: { exSeconds?: number; pxMs?: number; nx?: boolean }
  ): Promise<'OK' | null>;
  del(...keys: string[]): Promise<number>;
  incr(key: string): Promise<number>;
  decr(key: string): Promise<number>;
  expire(key: string, seconds: number): Promise<number>;
  hset(key: string, fieldValues: Record<string, string>): Promise<number>;
  hget(key: string, field: string): Promise<string | null>;
  hgetall(key: string): Promise<Record<string, string>>;
  hdel(key: string, ...fields: string[]): Promise<number>;
  rpush(key: string, ...values: string[]): Promise<number>;
  lpush(key: string, ...values: string[]): Promise<number>;
  lpop(key: string): Promise<string | null>;
  llen(key: string): Promise<number>;
  lrange(key: string, start: number, stop: number): Promise<string[]>;
  lrem(key: string, count: number, value: string): Promise<number>;
  ltrim(key: string, start: number, stop: number): Promise<'OK'>;
  zadd(key: string, score: number, member: string): Promise<number>;
  zrem(key: string, ...members: string[]): Promise<number>;
  zcard(key: string): Promise<number>;
  zrangebyscore(key: string, min: string | number, max: string | number): Promise<string[]>;
  zremrangebyrank(key: string, start: number, stop: number): Promise<number>;
  eval(script: string, keys: string[], args: Array<string | number>): Promise<RedisReply>;
  publish(channel: string, message: string): Promise<number>;
  info(section?: string): Promise<string>;
}

export interface RedisPubSubSubscription {
  subscribe(channel: string, handler: (channel: string, message: string) => void): Promise<void>;
  unsubscribe(
    channel: string,
    handler?: (channel: string, message: string) => void
  ): Promise<void>;
  close(): Promise<void>;
}

export function encodeRespCommand(args: Array<string | number | Buffer>): Buffer {
  const parts: Buffer[] = [Buffer.from(`*${args.length}\r\n`, 'utf8')];
  for (const arg of args) {
    const buf = Buffer.isBuffer(arg) ? arg : Buffer.from(String(arg), 'utf8');
    parts.push(Buffer.from(`$${buf.length}\r\n`, 'utf8'));
    parts.push(buf);
    parts.push(Buffer.from('\r\n', 'utf8'));
  }
  return Buffer.concat(parts);
}

export interface RespParseOutcome {
  ok: boolean;
  value?: RedisReply;
  errorMessage?: string;
  bytesConsumed: number;
}

/**
 * Incremental binary-safe RESP2 parser with strict frame & bulk bounds.
 * Returns null when more bytes are needed to complete the current frame.
 */
export function tryParseRespFrame(buffer: Buffer, offset = 0): RespParseOutcome | null {
  if (offset >= buffer.length) return null;

  const prefix = buffer[offset];
  const crlfIdx = buffer.indexOf('\r\n', offset + 1, 'utf8');
  if (crlfIdx === -1) return null;

  const headerLine = buffer.subarray(offset + 1, crlfIdx).toString('utf8');
  const nextPos = crlfIdx + 2;

  switch (prefix) {
    case 43: // '+' Simple String
      return { ok: true, value: headerLine, bytesConsumed: nextPos - offset };
    case 45: // '-' Error
      return { ok: false, errorMessage: headerLine, bytesConsumed: nextPos - offset };
    case 58: { // ':' Integer
      const n = Number.parseInt(headerLine, 10);
      return { ok: true, value: Number.isFinite(n) ? n : 0, bytesConsumed: nextPos - offset };
    }
    case 36: { // '$' Bulk String
      const len = Number.parseInt(headerLine, 10);
      if (len === -1) {
        return { ok: true, value: null, bytesConsumed: nextPos - offset };
      }
      if (!Number.isFinite(len) || len < 0 || len > MAX_RESP_BULK_BYTES) {
        return {
          ok: false,
          errorMessage: `Invalid or oversized RESP bulk length: ${headerLine}`,
          bytesConsumed: nextPos - offset,
        };
      }
      const endPos = nextPos + len + 2;
      if (buffer.length < endPos) return null;
      if (buffer[nextPos + len] !== 13 || buffer[nextPos + len + 1] !== 10) {
        return {
          ok: false,
          errorMessage: 'Malformed RESP bulk string missing CRLF terminator.',
          bytesConsumed: endPos - offset,
        };
      }
      const body = buffer.subarray(nextPos, nextPos + len).toString('utf8');
      return { ok: true, value: body, bytesConsumed: endPos - offset };
    }
    case 42: { // '*' Array
      const count = Number.parseInt(headerLine, 10);
      if (count === -1) {
        return { ok: true, value: null, bytesConsumed: nextPos - offset };
      }
      if (!Number.isFinite(count) || count < 0 || count > 1_000_000) {
        return {
          ok: false,
          errorMessage: `Invalid RESP array count: ${headerLine}`,
          bytesConsumed: nextPos - offset,
        };
      }
      const items: RedisReply[] = [];
      let cursor = nextPos;
      for (let i = 0; i < count; i++) {
        const child = tryParseRespFrame(buffer, cursor);
        if (!child) return null;
        if (!child.ok) {
          return {
            ok: false,
            errorMessage: child.errorMessage,
            bytesConsumed: cursor + child.bytesConsumed - offset,
          };
        }
        items.push(child.value ?? null);
        cursor += child.bytesConsumed;
      }
      return { ok: true, value: items, bytesConsumed: cursor - offset };
    }
    default:
      return {
        ok: false,
        errorMessage: `Unexpected RESP prefix byte: ${prefix}`,
        bytesConsumed: nextPos - offset,
      };
  }
}

export function parseRedisUrl(rawUrl: string): {
  host: string;
  port: number;
  useTls: boolean;
  username?: string;
  password?: string;
  db: number;
} {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
    throw new Error(`Unsupported Redis protocol "${parsed.protocol}". Expected redis:// or rediss://.`);
  }
  const dbPath = parsed.pathname.replace(/^\//, '');
  const db = dbPath ? Number.parseInt(dbPath, 10) : 0;
  return {
    host: parsed.hostname || '127.0.0.1',
    port: parsed.port ? Number.parseInt(parsed.port, 10) : 6379,
    useTls: parsed.protocol === 'rediss:',
    username: parsed.username ? decodeURIComponent(parsed.username) : undefined,
    password: parsed.password ? decodeURIComponent(parsed.password) : undefined,
    db: Number.isFinite(db) && db >= 0 ? db : 0,
  };
}

interface PendingRequest {
  resolve: (value: RedisReply) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function openRawRedisSocket(options: RedisConnectionOptions): Promise<net.Socket | tls.TLSSocket> {
  const spec = parseRedisUrl(options.url);
  const timeoutMs = options.connectTimeoutMs ?? 4_000;

  return new Promise((resolve, reject) => {
    let settled = false;
    const onTimeout = () => {
      if (settled) return;
      settled = true;
      sock.destroy();
      reject(new Error(`Redis connection timed out after ${timeoutMs}ms.`));
    };

    let sock: net.Socket | tls.TLSSocket;
    if (spec.useTls) {
      const ca = options.tlsCaPath ? fs.readFileSync(options.tlsCaPath) : undefined;
      sock = tls.connect({
        host: spec.host,
        port: spec.port,
        servername: spec.host,
        rejectUnauthorized: options.rejectUnauthorized ?? true,
        ...(ca ? { ca } : {}),
      });
    } else {
      sock = net.createConnection({ host: spec.host, port: spec.port });
    }

    const timer = setTimeout(onTimeout, timeoutMs);
    timer.unref?.();

    const readyEvent = spec.useTls ? 'secureConnect' : 'connect';
    sock.once(readyEvent, () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.setNoDelay(true);
      resolve(sock);
    });

    sock.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
  });
}

/**
 * Zero-dependency RESP2 TCP/TLS client for Redis & Valkey.
 * Enforces strict pipelined frame synchronization (resets socket on timeout),
 * bounded pending queue/RX buffers, ACL auth, TLS CA pinning, and Lua EVAL.
 */
export class RedisRespClient implements RedisClientLike {
  private readonly options: RedisConnectionOptions;
  private socket: net.Socket | tls.TLSSocket | null = null;
  private rxBuffer: Buffer = Buffer.alloc(0);
  private readonly pending: PendingRequest[] = [];
  private connectPromise: Promise<void> | null = null;
  private closed = false;

  constructor(options: RedisConnectionOptions) {
    this.options = options;
  }

  get connected(): boolean {
    return Boolean(this.socket && !this.socket.destroyed && !this.closed);
  }

  async connect(): Promise<void> {
    if (this.connected) return;
    if (this.connectPromise) return this.connectPromise;

    this.closed = false;
    this.connectPromise = (async () => {
      const sock = await openRawRedisSocket(this.options);
      this.socket = sock;
      this.rxBuffer = Buffer.alloc(0);

      sock.on('data', (chunk: Buffer) => this.handleData(chunk));
      sock.on('error', (err) => {
        if (this.socket === sock) {
          this.resetSocket(err);
        }
      });
      sock.on('close', () => {
        if (this.socket === sock) {
          this.socket = null;
          this.rxBuffer = Buffer.alloc(0);
          this.failAllPending(new Error('Redis connection closed.'));
        }
      });

      const spec = parseRedisUrl(this.options.url);
      if (spec.password) {
        const authArgs = spec.username ? ['AUTH', spec.username, spec.password] : ['AUTH', spec.password];
        await this.sendRawCommand(authArgs);
      }
      if (spec.db > 0) {
        await this.sendRawCommand(['SELECT', spec.db]);
      }
    })();

    try {
      await this.connectPromise;
    } finally {
      this.connectPromise = null;
    }
  }

  private resetSocket(err: Error): void {
    const sock = this.socket;
    this.socket = null;
    this.rxBuffer = Buffer.alloc(0);
    this.failAllPending(err);
    if (sock && !sock.destroyed) {
      sock.destroy();
    }
  }

  private failAllPending(err: Error): void {
    while (this.pending.length > 0) {
      const req = this.pending.shift()!;
      clearTimeout(req.timer);
      req.reject(err);
    }
  }

  private handleData(chunk: Buffer): void {
    if (this.rxBuffer.length + chunk.length > MAX_RESP_RX_BUFFER_BYTES) {
      this.resetSocket(new Error('REDIS_BUFFER_OVERFLOW: RESP RX buffer exceeded 32 MiB limit.'));
      return;
    }

    this.rxBuffer = this.rxBuffer.length === 0 ? chunk : Buffer.concat([this.rxBuffer, chunk]);

    let offset = 0;
    while (offset < this.rxBuffer.length) {
      const frame = tryParseRespFrame(this.rxBuffer, offset);
      if (!frame) break;
      offset += frame.bytesConsumed;

      const req = this.pending.shift();
      if (!req) continue;
      clearTimeout(req.timer);
      if (!frame.ok) {
        req.reject(new Error(`REDIS_ERROR: ${frame.errorMessage || 'Unknown Redis error'}`));
      } else {
        req.resolve(frame.value ?? null);
      }
    }

    if (offset > 0) {
      this.rxBuffer = offset >= this.rxBuffer.length ? Buffer.alloc(0) : this.rxBuffer.subarray(offset);
    }
  }

  private sendRawCommand(args: Array<string | number | Buffer>): Promise<RedisReply> {
    const sock = this.socket;
    if (!sock || sock.destroyed) {
      return Promise.reject(new Error('Redis socket is not connected.'));
    }
    if (this.pending.length >= MAX_REDIS_PENDING_REQUESTS) {
      return Promise.reject(new Error('REDIS_BACKPRESSURE: Too many pending pipelined Redis commands.'));
    }

    const timeoutMs = this.options.commandTimeoutMs ?? 5_000;
    const payload = encodeRespCommand(args);

    return new Promise((resolve, reject) => {
      const reqEntry: PendingRequest = {
        resolve,
        reject,
        timer: undefined as unknown as ReturnType<typeof setTimeout>,
      };

      const timer = setTimeout(() => {
        const timeoutErr = new Error(
          `Redis command ${String(args[0])} timed out after ${timeoutMs}ms.`
        );
        // Destroy socket on timeout to guarantee zero RESP2 pipelining desynchronization
        const idx = this.pending.indexOf(reqEntry);
        if (idx !== -1) {
          this.pending.splice(idx, 1);
        }
        reqEntry.reject(timeoutErr);
        this.resetSocket(
          new Error(`Redis socket reset due to command ${String(args[0])} timeout.`)
        );
      }, timeoutMs);
      timer.unref?.();
      reqEntry.timer = timer;

      this.pending.push(reqEntry);
      sock.write(payload, (err) => {
        if (err) {
          clearTimeout(timer);
          const idx = this.pending.indexOf(reqEntry);
          if (idx !== -1) {
            this.pending.splice(idx, 1);
            reqEntry.reject(err);
          }
          this.resetSocket(err);
        }
      });
    });
  }

  async command(args: Array<string | number | Buffer>): Promise<RedisReply> {
    if (this.closed) {
      this.closed = false;
    }
    if (!this.connected) {
      await this.connect();
    }
    return this.sendRawCommand(args);
  }

  async close(): Promise<void> {
    this.closed = true;
    const sock = this.socket;
    this.socket = null;
    this.rxBuffer = Buffer.alloc(0);
    this.failAllPending(new Error('Redis client closed.'));
    if (sock && !sock.destroyed) {
      sock.end();
      sock.destroy();
    }
  }

  async ping(): Promise<string> {
    const res = await this.command(['PING']);
    return String(res ?? '');
  }

  async get(key: string): Promise<string | null> {
    const res = await this.command(['GET', key]);
    return res === null ? null : String(res);
  }

  async set(
    key: string,
    value: string,
    options?: { exSeconds?: number; pxMs?: number; nx?: boolean }
  ): Promise<'OK' | null> {
    const args: Array<string | number> = ['SET', key, value];
    if (options?.exSeconds) args.push('EX', Math.max(1, Math.floor(options.exSeconds)));
    if (options?.pxMs) args.push('PX', Math.max(1, Math.floor(options.pxMs)));
    if (options?.nx) args.push('NX');
    const res = await this.command(args);
    return res === 'OK' ? 'OK' : null;
  }

  async del(...keys: string[]): Promise<number> {
    if (keys.length === 0) return 0;
    return Number((await this.command(['DEL', ...keys])) ?? 0);
  }

  async incr(key: string): Promise<number> {
    return Number((await this.command(['INCR', key])) ?? 0);
  }

  async decr(key: string): Promise<number> {
    return Number((await this.command(['DECR', key])) ?? 0);
  }

  async expire(key: string, seconds: number): Promise<number> {
    return Number((await this.command(['EXPIRE', key, Math.max(1, Math.floor(seconds))])) ?? 0);
  }

  async hset(key: string, fieldValues: Record<string, string>): Promise<number> {
    const entries = Object.entries(fieldValues);
    if (entries.length === 0) return 0;
    const flat: string[] = [];
    for (const [f, v] of entries) {
      flat.push(f, v);
    }
    return Number((await this.command(['HSET', key, ...flat])) ?? 0);
  }

  async hget(key: string, field: string): Promise<string | null> {
    const res = await this.command(['HGET', key, field]);
    return res === null ? null : String(res);
  }

  async hgetall(key: string): Promise<Record<string, string>> {
    const res = await this.command(['HGETALL', key]);
    if (!Array.isArray(res)) return {};
    const out: Record<string, string> = {};
    for (let i = 0; i + 1 < res.length; i += 2) {
      out[String(res[i])] = String(res[i + 1] ?? '');
    }
    return out;
  }

  async hdel(key: string, ...fields: string[]): Promise<number> {
    if (fields.length === 0) return 0;
    return Number((await this.command(['HDEL', key, ...fields])) ?? 0);
  }

  async rpush(key: string, ...values: string[]): Promise<number> {
    if (values.length === 0) return 0;
    return Number((await this.command(['RPUSH', key, ...values])) ?? 0);
  }

  async lpush(key: string, ...values: string[]): Promise<number> {
    if (values.length === 0) return 0;
    return Number((await this.command(['LPUSH', key, ...values])) ?? 0);
  }

  async lpop(key: string): Promise<string | null> {
    const res = await this.command(['LPOP', key]);
    return res === null ? null : String(res);
  }

  async llen(key: string): Promise<number> {
    return Number((await this.command(['LLEN', key])) ?? 0);
  }

  async lrange(key: string, start: number, stop: number): Promise<string[]> {
    const res = await this.command(['LRANGE', key, start, stop]);
    return Array.isArray(res) ? res.map((x) => String(x ?? '')) : [];
  }

  async lrem(key: string, count: number, value: string): Promise<number> {
    return Number((await this.command(['LREM', key, count, value])) ?? 0);
  }

  async ltrim(key: string, start: number, stop: number): Promise<'OK'> {
    await this.command(['LTRIM', key, start, stop]);
    return 'OK';
  }

  async zadd(key: string, score: number, member: string): Promise<number> {
    return Number((await this.command(['ZADD', key, score, member])) ?? 0);
  }

  async zrem(key: string, ...members: string[]): Promise<number> {
    if (members.length === 0) return 0;
    return Number((await this.command(['ZREM', key, ...members])) ?? 0);
  }

  async zcard(key: string): Promise<number> {
    return Number((await this.command(['ZCARD', key])) ?? 0);
  }

  async zrangebyscore(key: string, min: string | number, max: string | number): Promise<string[]> {
    const res = await this.command(['ZRANGEBYSCORE', key, min, max]);
    return Array.isArray(res) ? res.map((x) => String(x ?? '')) : [];
  }

  async zremrangebyrank(key: string, start: number, stop: number): Promise<number> {
    return Number((await this.command(['ZREMRANGEBYRANK', key, start, stop])) ?? 0);
  }

  async eval(
    script: string,
    keys: string[],
    args: Array<string | number>
  ): Promise<RedisReply> {
    return this.command(['EVAL', script, keys.length, ...keys, ...args]);
  }

  async publish(channel: string, message: string): Promise<number> {
    return Number((await this.command(['PUBLISH', channel, message])) ?? 0);
  }

  async info(section?: string): Promise<string> {
    const res = await this.command(section ? ['INFO', section] : ['INFO']);
    return String(res ?? '');
  }

  createSubscriber(): RedisPubSubSubscription {
    return new RedisRespSubscriber(this.options);
  }
}

export class RedisRespSubscriber implements RedisPubSubSubscription {
  private readonly options: RedisConnectionOptions;
  private socket: net.Socket | tls.TLSSocket | null = null;
  private rxBuffer: Buffer = Buffer.alloc(0);
  private readonly handlers = new Map<string, Set<(ch: string, msg: string) => void>>();
  private connectPromise: Promise<void> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  private closed = false;

  constructor(options: RedisConnectionOptions) {
    this.options = options;
  }

  private sendHandshakeCommand(
    sock: net.Socket | tls.TLSSocket,
    args: Array<string | number>
  ): Promise<RedisReply> {
    const timeoutMs = this.options.commandTimeoutMs ?? 5_000;
    return new Promise((resolve, reject) => {
      let buf: Buffer = Buffer.alloc(0);
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`Redis subscriber ${String(args[0])} timed out.`));
      }, timeoutMs);
      timer.unref?.();

      const onData = (chunk: Buffer) => {
        buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
        const frame = tryParseRespFrame(buf, 0);
        if (!frame) return;
        cleanup();
        if (!frame.ok) {
          reject(new Error(`REDIS_ERROR: ${frame.errorMessage || 'Handshake error'}`));
        } else {
          resolve(frame.value ?? null);
        }
      };
      const onErr = (err: Error) => {
        cleanup();
        reject(err);
      };
      const onClose = () => {
        cleanup();
        reject(new Error('Redis subscriber socket closed during handshake.'));
      };
      const cleanup = () => {
        clearTimeout(timer);
        sock.off('data', onData);
        sock.off('error', onErr);
        sock.off('close', onClose);
      };

      sock.on('data', onData);
      sock.once('error', onErr);
      sock.once('close', onClose);
      sock.write(encodeRespCommand(args));
    });
  }

  private scheduleReconnect(): void {
    if (this.closed || this.handlers.size === 0 || this.reconnectTimer) return;
    const delayMs = Math.min(5_000, 150 * Math.pow(2, this.reconnectAttempts));
    this.reconnectAttempts = Math.min(this.reconnectAttempts + 1, 6);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closed || this.handlers.size === 0) return;
      void this.ensureConnected()
        .then(() => {
          this.reconnectAttempts = 0;
          const channels = Array.from(this.handlers.keys());
          if (channels.length > 0 && this.socket && !this.socket.destroyed) {
            this.socket.write(encodeRespCommand(['SUBSCRIBE', ...channels]));
          }
        })
        .catch(() => {
          this.scheduleReconnect();
        });
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  private async ensureConnected(): Promise<void> {
    if (this.socket && !this.socket.destroyed && !this.closed) return;
    if (this.connectPromise) return this.connectPromise;

    this.closed = false;
    this.connectPromise = (async () => {
      const sock = await openRawRedisSocket(this.options);
      const spec = parseRedisUrl(this.options.url);

      try {
        if (spec.password) {
          const authArgs = spec.username
            ? ['AUTH', spec.username, spec.password]
            : ['AUTH', spec.password];
          await this.sendHandshakeCommand(sock, authArgs);
        }
        if (spec.db > 0) {
          await this.sendHandshakeCommand(sock, ['SELECT', spec.db]);
        }
      } catch (err) {
        sock.destroy();
        throw err;
      }

      this.socket = sock;
      this.rxBuffer = Buffer.alloc(0);
      this.reconnectAttempts = 0;

      sock.on('data', (chunk: Buffer) => this.handleData(chunk));
      sock.on('close', () => {
        if (this.socket === sock) {
          this.socket = null;
          this.rxBuffer = Buffer.alloc(0);
          this.scheduleReconnect();
        }
      });
      sock.on('error', () => {
        if (this.socket === sock) {
          this.socket = null;
          this.rxBuffer = Buffer.alloc(0);
          sock.destroy();
          this.scheduleReconnect();
        }
      });
    })();

    try {
      await this.connectPromise;
    } finally {
      this.connectPromise = null;
    }
  }

  private handleData(chunk: Buffer): void {
    if (this.rxBuffer.length + chunk.length > MAX_RESP_RX_BUFFER_BYTES) {
      const sock = this.socket;
      this.socket = null;
      this.rxBuffer = Buffer.alloc(0);
      sock?.destroy();
      this.scheduleReconnect();
      return;
    }
    this.rxBuffer = this.rxBuffer.length === 0 ? chunk : Buffer.concat([this.rxBuffer, chunk]);
    let offset = 0;
    while (offset < this.rxBuffer.length) {
      const frame = tryParseRespFrame(this.rxBuffer, offset);
      if (!frame) break;
      offset += frame.bytesConsumed;
      if (!frame.ok || !Array.isArray(frame.value)) continue;
      const kind = String(frame.value[0] ?? '');
      if (kind === 'message' && frame.value.length >= 3) {
        const channel = String(frame.value[1] ?? '');
        const message = String(frame.value[2] ?? '');
        const set = this.handlers.get(channel);
        if (set) {
          for (const handler of Array.from(set)) {
            try {
              handler(channel, message);
            } catch {
              // Isolate handler failure
            }
          }
        }
      }
    }
    if (offset > 0) {
      this.rxBuffer = offset >= this.rxBuffer.length ? Buffer.alloc(0) : this.rxBuffer.subarray(offset);
    }
  }

  async subscribe(
    channel: string,
    handler: (channel: string, message: string) => void
  ): Promise<void> {
    await this.ensureConnected();
    let set = this.handlers.get(channel);
    const needWireSub = !set || set.size === 0;
    if (!set) {
      set = new Set();
      this.handlers.set(channel, set);
    }
    if (!set.has(handler)) {
      set.add(handler);
    }
    if (needWireSub && this.socket && !this.socket.destroyed) {
      this.socket.write(encodeRespCommand(['SUBSCRIBE', channel]));
    }
  }

  async unsubscribe(
    channel: string,
    handler?: (channel: string, message: string) => void
  ): Promise<void> {
    const set = this.handlers.get(channel);
    if (!set) return;

    if (handler) {
      set.delete(handler);
      if (set.size > 0) {
        return;
      }
    }

    this.handlers.delete(channel);
    if (this.socket && !this.socket.destroyed) {
      this.socket.write(encodeRespCommand(['UNSUBSCRIBE', channel]));
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.handlers.clear();
    const sock = this.socket;
    this.socket = null;
    this.rxBuffer = Buffer.alloc(0);
    if (sock && !sock.destroyed) {
      sock.end();
      sock.destroy();
    }
  }
}

export function buildRedisConnectionOptions(
  env: Record<string, string | undefined> = process.env
): RedisConnectionOptions | null {
  const url = env.ORIV_REDIS_URL?.trim() || env.REDIS_URL?.trim();
  if (!url) return null;
  try {
    parseRedisUrl(url);
  } catch {
    return null;
  }
  const rejectRaw = env.ORIV_REDIS_REJECT_UNAUTHORIZED?.trim().toLowerCase();
  return {
    url,
    tlsCaPath: env.ORIV_REDIS_TLS_CA_PATH?.trim() || undefined,
    rejectUnauthorized: rejectRaw === 'false' ? false : true,
    connectTimeoutMs: Number.parseInt(env.ORIV_REDIS_CONNECT_TIMEOUT_MS || '4000', 10) || 4000,
    commandTimeoutMs: Number.parseInt(env.ORIV_REDIS_COMMAND_TIMEOUT_MS || '5000', 10) || 5000,
  };
}
