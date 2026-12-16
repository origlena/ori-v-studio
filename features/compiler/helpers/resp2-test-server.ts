import net from 'node:net';
import { tryParseRespFrame, type RedisReply } from '@/server/compiler/queue/redis-client';

function encodeRespReply(value: RedisReply | Error): Buffer {
  if (value instanceof Error) {
    return Buffer.from(`-${value.message}\r\n`, 'utf8');
  }
  if (value === null) {
    return Buffer.from('$-1\r\n', 'utf8');
  }
  if (typeof value === 'number') {
    return Buffer.from(`:${Math.trunc(value)}\r\n`, 'utf8');
  }
  if (typeof value === 'string') {
    const buf = Buffer.from(value, 'utf8');
    return Buffer.concat([
      Buffer.from(`$${buf.length}\r\n`, 'utf8'),
      buf,
      Buffer.from('\r\n', 'utf8'),
    ]);
  }
  if (Array.isArray(value)) {
    const parts: Buffer[] = [Buffer.from(`*${value.length}\r\n`, 'utf8')];
    for (const item of value) {
      parts.push(encodeRespReply(item));
    }
    return Buffer.concat(parts);
  }
  return Buffer.from('$-1\r\n', 'utf8');
}

function encodeSimpleString(str: string): Buffer {
  return Buffer.from(`+${str}\r\n`, 'utf8');
}

interface StringEntry {
  value: string;
  expiresAtMs?: number;
}

interface ZSetEntry {
  member: string;
  score: number;
}

/**
 * Lightweight in-process TCP RESP2 server for deterministic distributed-queue
 * & multi-instance integration testing over real TCP sockets.
 */
export class Resp2TestServer {
  private server: net.Server | null = null;
  private readonly sockets = new Set<net.Socket>();
  private readonly strings = new Map<string, StringEntry>();
  private readonly hashes = new Map<string, Map<string, string>>();
  private readonly lists = new Map<string, string[]>();
  private readonly zsets = new Map<string, ZSetEntry[]>();
  private readonly subscribers = new Map<string, Set<net.Socket>>();
  private readonly requiredPassword?: string;
  delayNextCommandMs = 0;
  readonly subscribedChannelsLog: string[] = [];
  port = 0;

  constructor(options?: { password?: string }) {
    this.requiredPassword = options?.password;
  }

  dropAllSubscribers(): void {
    for (const set of this.subscribers.values()) {
      for (const sock of set) {
        sock.destroy();
      }
      set.clear();
    }
  }

  get url(): string {
    return this.requiredPassword
      ? `redis://:${encodeURIComponent(this.requiredPassword)}@127.0.0.1:${this.port}/0`
      : `redis://127.0.0.1:${this.port}/0`;
  }

  async start(): Promise<number> {
    this.server = net.createServer((socket) => {
      this.sockets.add(socket);
      let rx: Buffer = Buffer.alloc(0);
      let authed = !this.requiredPassword;
      let isPubSub = false;

      socket.on('data', (chunk: Buffer) => {
        rx = rx.length === 0 ? chunk : Buffer.concat([rx, chunk]);
        let offset = 0;
        while (offset < rx.length) {
          const frame = tryParseRespFrame(rx, offset);
          if (!frame) break;
          offset += frame.bytesConsumed;
          if (!frame.ok || !Array.isArray(frame.value)) {
            socket.write(encodeRespReply(new Error('ERR malformed command')));
            continue;
          }
          const args = frame.value.map((x) => (x === null ? '' : String(x)));
          const cmd = (args[0] || '').toUpperCase();

          if (cmd === 'AUTH') {
            const pass = args.length >= 3 ? args[2] : args[1];
            if (!this.requiredPassword || pass === this.requiredPassword) {
              authed = true;
              socket.write(encodeSimpleString('OK'));
            } else {
              socket.write(encodeRespReply(new Error('WRONGPASS invalid password')));
            }
            continue;
          }

          if (!authed) {
            socket.write(encodeRespReply(new Error('NOAUTH Authentication required.')));
            continue;
          }

          if (cmd === 'SUBSCRIBE') {
            isPubSub = true;
            for (let i = 1; i < args.length; i++) {
              const ch = args[i];
              this.subscribedChannelsLog.push(ch);
              let set = this.subscribers.get(ch);
              if (!set) {
                set = new Set();
                this.subscribers.set(ch, set);
              }
              set.add(socket);
              socket.write(encodeRespReply(['subscribe', ch, set.size]));
            }
            continue;
          }

          if (cmd === 'UNSUBSCRIBE') {
            for (let i = 1; i < args.length; i++) {
              const ch = args[i];
              const set = this.subscribers.get(ch);
              set?.delete(socket);
              socket.write(encodeRespReply(['unsubscribe', ch, set?.size ?? 0]));
            }
            continue;
          }

          if (isPubSub) {
            socket.write(encodeRespReply(new Error('ERR only SUBSCRIBE/UNSUBSCRIBE allowed in pubsub mode')));
            continue;
          }

          const out = this.executeCommand(cmd, args.slice(1));
          const writeReply = () => {
            if (socket.destroyed) return;
            if (out === 'SIMPLE_OK') {
              socket.write(encodeSimpleString('OK'));
            } else if (out === 'SIMPLE_PONG') {
              socket.write(encodeSimpleString('PONG'));
            } else {
              socket.write(encodeRespReply(out));
            }
          };

          const delay = this.delayNextCommandMs;
          if (delay > 0) {
            this.delayNextCommandMs = 0;
            setTimeout(writeReply, delay).unref();
          } else {
            writeReply();
          }
        }
        if (offset > 0) {
          rx = offset >= rx.length ? Buffer.alloc(0) : rx.subarray(offset);
        }
      });

      socket.on('close', () => {
        this.sockets.delete(socket);
        for (const set of this.subscribers.values()) {
          set.delete(socket);
        }
      });
      socket.on('error', () => {
        this.sockets.delete(socket);
      });
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(0, '127.0.0.1', () => {
        const addr = this.server!.address();
        if (addr && typeof addr === 'object') {
          this.port = addr.port;
        }
        resolve();
      });
    });
    return this.port;
  }

  async stop(): Promise<void> {
    for (const sock of this.sockets) {
      sock.destroy();
    }
    this.sockets.clear();
    this.subscribers.clear();
    if (this.server) {
      await new Promise<void>((resolve) => this.server!.close(() => resolve()));
      this.server = null;
    }
  }

  private getString(key: string): string | null {
    const entry = this.strings.get(key);
    if (!entry) return null;
    if (entry.expiresAtMs !== undefined && Date.now() > entry.expiresAtMs) {
      this.strings.delete(key);
      return null;
    }
    return entry.value;
  }

  private setString(key: string, value: string, ttlMs?: number): void {
    this.strings.set(key, {
      value,
      expiresAtMs: ttlMs !== undefined ? Date.now() + ttlMs : undefined,
    });
  }

  private setExpiry(key: string, seconds: number): number {
    const ttlMs = seconds * 1000;
    const str = this.strings.get(key);
    if (str) {
      str.expiresAtMs = Date.now() + ttlMs;
      return 1;
    }
    if (this.hashes.has(key) || this.lists.has(key) || this.zsets.has(key)) {
      return 1;
    }
    return 0;
  }

  private getOrCreateZSet(key: string): ZSetEntry[] {
    let arr = this.zsets.get(key);
    if (!arr) {
      arr = [];
      this.zsets.set(key, arr);
    }
    return arr;
  }

  private zadd(key: string, score: number, member: string): number {
    const arr = this.getOrCreateZSet(key);
    const existing = arr.find((e) => e.member === member);
    let added = 0;
    if (existing) {
      existing.score = score;
    } else {
      arr.push({ member, score });
      added = 1;
    }
    arr.sort((a, b) => a.score - b.score || a.member.localeCompare(b.member));
    return added;
  }

  private zrem(key: string, members: string[]): number {
    const arr = this.zsets.get(key);
    if (!arr) return 0;
    let removed = 0;
    for (const m of members) {
      const idx = arr.findIndex((e) => e.member === m);
      if (idx !== -1) {
        arr.splice(idx, 1);
        removed += 1;
      }
    }
    return removed;
  }

  private executeCommand(
    cmd: string,
    args: string[]
  ): RedisReply | Error | 'SIMPLE_OK' | 'SIMPLE_PONG' {
    switch (cmd) {
      case 'PING':
        return args.length > 0 ? args[0] : 'SIMPLE_PONG';
      case 'SELECT':
        return 'SIMPLE_OK';
      case 'INFO':
        return '# Server\r\nredis_version:7.4.0-test\r\n';
      case 'GET':
        return this.getString(args[0]);
      case 'SET': {
        const key = args[0];
        const val = args[1];
        let ttlMs: number | undefined;
        let nx = false;
        for (let i = 2; i < args.length; i++) {
          const opt = args[i].toUpperCase();
          if (opt === 'EX' && args[i + 1]) {
            ttlMs = Number.parseInt(args[++i], 10) * 1000;
          } else if (opt === 'PX' && args[i + 1]) {
            ttlMs = Number.parseInt(args[++i], 10);
          } else if (opt === 'NX') {
            nx = true;
          }
        }
        if (nx && this.getString(key) !== null) return null;
        this.setString(key, val, ttlMs);
        return 'SIMPLE_OK';
      }
      case 'DEL': {
        let count = 0;
        for (const k of args) {
          if (
            this.strings.delete(k) ||
            this.hashes.delete(k) ||
            this.lists.delete(k) ||
            this.zsets.delete(k)
          ) {
            count += 1;
          }
        }
        return count;
      }
      case 'INCR': {
        const cur = Number.parseInt(this.getString(args[0]) ?? '0', 10) || 0;
        const next = cur + 1;
        this.setString(args[0], String(next));
        return next;
      }
      case 'DECR': {
        const cur = Number.parseInt(this.getString(args[0]) ?? '0', 10) || 0;
        const next = cur - 1;
        this.setString(args[0], String(next));
        return next;
      }
      case 'EXPIRE':
        return this.setExpiry(args[0], Number.parseInt(args[1] || '1', 10));
      case 'HSET': {
        const key = args[0];
        let map = this.hashes.get(key);
        if (!map) {
          map = new Map();
          this.hashes.set(key, map);
        }
        let added = 0;
        for (let i = 1; i + 1 < args.length; i += 2) {
          if (!map.has(args[i])) added += 1;
          map.set(args[i], args[i + 1]);
        }
        return added;
      }
      case 'HGET':
        return this.hashes.get(args[0])?.get(args[1]) ?? null;
      case 'HGETALL': {
        const map = this.hashes.get(args[0]);
        if (!map) return [];
        const flat: string[] = [];
        for (const [k, v] of map.entries()) flat.push(k, v);
        return flat;
      }
      case 'HDEL': {
        const map = this.hashes.get(args[0]);
        if (!map) return 0;
        let removed = 0;
        for (let i = 1; i < args.length; i++) {
          if (map.delete(args[i])) removed += 1;
        }
        return removed;
      }
      case 'RPUSH': {
        let arr = this.lists.get(args[0]);
        if (!arr) {
          arr = [];
          this.lists.set(args[0], arr);
        }
        arr.push(...args.slice(1));
        return arr.length;
      }
      case 'LPUSH': {
        let arr = this.lists.get(args[0]);
        if (!arr) {
          arr = [];
          this.lists.set(args[0], arr);
        }
        for (let i = 1; i < args.length; i++) arr.unshift(args[i]);
        return arr.length;
      }
      case 'LPOP': {
        const arr = this.lists.get(args[0]);
        if (!arr || arr.length === 0) return null;
        return arr.shift() ?? null;
      }
      case 'LLEN':
        return this.lists.get(args[0])?.length ?? 0;
      case 'LRANGE': {
        const arr = this.lists.get(args[0]) ?? [];
        const start = Number.parseInt(args[1], 10);
        const rawStop = Number.parseInt(args[2], 10);
        const stop = rawStop < 0 ? arr.length + rawStop : rawStop;
        return arr.slice(Math.max(0, start), stop + 1);
      }
      case 'LREM': {
        const arr = this.lists.get(args[0]);
        if (!arr) return 0;
        const count = Number.parseInt(args[1], 10);
        const val = args[2];
        let removed = 0;
        for (let i = 0; i < arr.length; ) {
          if (arr[i] === val && (count === 0 || removed < Math.abs(count))) {
            arr.splice(i, 1);
            removed += 1;
          } else {
            i += 1;
          }
        }
        return removed;
      }
      case 'LTRIM': {
        const arr = this.lists.get(args[0]);
        if (!arr) return 'SIMPLE_OK';
        const start = Number.parseInt(args[1], 10);
        const rawStop = Number.parseInt(args[2], 10);
        const stop = rawStop < 0 ? arr.length + rawStop : rawStop;
        this.lists.set(args[0], arr.slice(Math.max(0, start), stop + 1));
        return 'SIMPLE_OK';
      }
      case 'ZADD':
        return this.zadd(args[0], Number.parseFloat(args[1]), args[2]);
      case 'ZREM':
        return this.zrem(args[0], args.slice(1));
      case 'ZCARD':
        return this.zsets.get(args[0])?.length ?? 0;
      case 'ZRANGEBYSCORE': {
        const arr = this.zsets.get(args[0]) ?? [];
        const minStr = args[1];
        const maxStr = args[2];
        const minExclusive = minStr.startsWith('(');
        const minVal =
          minStr === '-inf'
            ? -Infinity
            : Number.parseFloat(minExclusive ? minStr.slice(1) : minStr);
        const maxVal = maxStr === '+inf' ? Infinity : Number.parseFloat(maxStr);
        return arr
          .filter((e) => (minExclusive ? e.score > minVal : e.score >= minVal) && e.score <= maxVal)
          .map((e) => e.member);
      }
      case 'ZREMRANGEBYRANK': {
        const arr = this.zsets.get(args[0]);
        if (!arr) return 0;
        const len = arr.length;
        let start = Number.parseInt(args[1], 10);
        let stop = Number.parseInt(args[2], 10);
        if (start < 0) start = len + start;
        if (stop < 0) stop = len + stop;
        start = Math.max(0, start);
        if (stop < start || start >= len) return 0;
        const delCount = Math.min(len - start, stop - start + 1);
        arr.splice(start, delCount);
        return delCount;
      }
      case 'PUBLISH': {
        const ch = args[0];
        const msg = args[1];
        const set = this.subscribers.get(ch);
        if (!set || set.size === 0) return 0;
        const frame = encodeRespReply(['message', ch, msg]);
        let delivered = 0;
        for (const sock of set) {
          if (!sock.destroyed) {
            sock.write(frame);
            delivered += 1;
          }
        }
        return delivered;
      }
      case 'EVAL':
        return this.executeEval(args);
      default:
        return new Error(`ERR unknown command '${cmd}'`);
    }
  }

  private executeEval(args: string[]): RedisReply | Error {
    const script = args[0] || '';
    const numKeys = Number.parseInt(args[1] || '0', 10);
    const keys = args.slice(2, 2 + numKeys);
    const argv = args.slice(2 + numKeys);

    if (script.includes('-- ORIV_OP:ENQUEUE')) {
      const [
        idemKey,
        activeFpKey,
        rateKey,
        pendingKey,
        userQueuedKey,
        jobKey,
        jobMetaKey,
        payloadKey,
        userBuildsKey,
      ] = keys;
      const [
        buildId,
        userId,
        nowMsRaw,
        rateWindowRaw,
        rateMaxRaw,
        maxQueuedGlobalRaw,
        maxUserQueuedRaw,
        idemTtlRaw,
        jobTtlRaw,
        jobJson,
        payloadJson,
        hasIdemFlag,
        prefix,
        projectId,
        architecture,
        attemptsArg,
        maxAttemptsArg,
      ] = argv;
      const nowMs = Number(nowMsRaw);
      const rateWindowMs = Number(rateWindowRaw);
      const rateMax = Number(rateMaxRaw);
      const maxQueuedGlobal = Number(maxQueuedGlobalRaw);
      const maxUserQueued = Number(maxUserQueuedRaw);
      const idemTtlSec = Number(idemTtlRaw);
      const jobTtlSec = Number(jobTtlRaw);

      if (hasIdemFlag === '1') {
        const existingId = this.getString(idemKey);
        if (existingId && this.getString(`${prefix}:job:${existingId}`)) {
          return JSON.stringify({ ok: true, deduplicated: true, existingId });
        }
      }

      const existingFpId = this.getString(activeFpKey);
      if (existingFpId) {
        const st = this.hashes.get(`${prefix}:jobmeta:${existingFpId}`)?.get('lifecycleState');
        if (
          st &&
          !['COMPLETED', 'FAILED', 'CANCELLED', 'TIMED_OUT', 'RESOURCE_LIMIT_EXCEEDED'].includes(st) &&
          this.getString(`${prefix}:job:${existingFpId}`)
        ) {
          return JSON.stringify({ ok: true, deduplicated: true, existingId: existingFpId });
        }
      }

      const rateArr = this.getOrCreateZSet(rateKey);
      const windowStart = nowMs - rateWindowMs;
      while (rateArr.length > 0 && rateArr[0].score <= windowStart) rateArr.shift();
      if (rateArr.length >= rateMax) {
        const oldest = rateArr[0]?.score ?? nowMs;
        const retryAfterSec = Math.max(1, Math.ceil((rateWindowMs - (nowMs - oldest)) / 1000));
        return JSON.stringify({ ok: false, status: 429, code: 'RATE_LIMITED', retryAfterSec });
      }

      const globalQueued = this.lists.get(pendingKey)?.length ?? 0;
      if (globalQueued >= maxQueuedGlobal) {
        return JSON.stringify({ ok: false, status: 429, code: 'QUEUE_FULL' });
      }

      const userQueued = this.zsets.get(userQueuedKey)?.length ?? 0;
      if (userQueued >= maxUserQueued) {
        return JSON.stringify({
          ok: false,
          status: 429,
          code: 'USER_QUEUE_LIMIT_REACHED',
          userQueued,
        });
      }

      this.zadd(rateKey, nowMs, `${buildId}:${nowMs}`);
      this.setString(jobKey, jobJson, jobTtlSec * 1000);
      this.executeCommand('HSET', [
        jobMetaKey,
        'buildId',
        buildId,
        'userId',
        userId,
        'projectId',
        projectId,
        'architecture',
        architecture,
        'lifecycleState',
        'QUEUED',
        'status',
        'queued',
        'attempts',
        attemptsArg ?? '0',
        'maxAttempts',
        maxAttemptsArg ?? '1',
      ]);
      this.setString(payloadKey, payloadJson, jobTtlSec * 1000);
      this.executeCommand('RPUSH', [pendingKey, buildId]);
      this.zadd(userQueuedKey, nowMs, buildId);
      this.zadd(userBuildsKey, nowMs, buildId);
      this.executeCommand('ZREMRANGEBYRANK', [userBuildsKey, '0', '-101']);
      this.setString(activeFpKey, buildId, idemTtlSec * 1000);
      if (hasIdemFlag === '1') {
        this.setString(idemKey, buildId, idemTtlSec * 1000);
      }
      return JSON.stringify({ ok: true, deduplicated: false, existingId: buildId });
    }

    if (script.includes('-- ORIV_OP:CLAIM')) {
      const [pendingKey, leasesKey] = keys;
      const [
        prefix,
        workerId,
        nowMsRaw,
        leaseTtlRaw,
        maxGlobalRaw,
        maxUserRaw,
        maxAvrRaw,
        maxEsp32Raw,
        nowIso,
      ] = argv;
      const nowMs = Number(nowMsRaw);
      const leaseTtlMs = Number(leaseTtlRaw);
      const maxGlobal = Number(maxGlobalRaw);
      const maxUser = Number(maxUserRaw);
      const maxAvr = Number(maxAvrRaw);
      const maxEsp32 = Number(maxEsp32Raw);

      let leaseMap = this.hashes.get(leasesKey);
      if (!leaseMap) {
        leaseMap = new Map();
        this.hashes.set(leasesKey, leaseMap);
      }

      const userCounts: Record<string, number> = {};
      const archCounts: Record<string, number> = { avr: 0, esp32: 0 };
      let activeGlobal = 0;

      for (const raw of leaseMap.values()) {
        const lease = JSON.parse(raw) as { userId: string; architecture: string };
        activeGlobal += 1;
        userCounts[lease.userId] = (userCounts[lease.userId] ?? 0) + 1;
        archCounts[lease.architecture] = (archCounts[lease.architecture] ?? 0) + 1;
      }

      if (activeGlobal >= maxGlobal) {
        return JSON.stringify({ claimed: false, reason: 'global_capacity' });
      }

      const pendingList = this.lists.get(pendingKey) ?? [];
      for (const buildId of [...pendingList.slice(0, 50)]) {
        const jobKey = `${prefix}:job:${buildId}`;
        const jobMetaKey = `${prefix}:jobmeta:${buildId}`;
        const payloadKey = `${prefix}:payload:${buildId}`;
        const jobRaw = this.getString(jobKey);
        const payloadRaw = this.getString(payloadKey);
        const metaMap = this.hashes.get(jobMetaKey);
        const st = metaMap?.get('lifecycleState');
        if (!jobRaw || !payloadRaw || !st) {
          this.executeCommand('LREM', [pendingKey, '1', buildId]);
          continue;
        }
        const uid = metaMap?.get('userId') ?? '';
        const arch = metaMap?.get('architecture') ?? 'avr';
        if (st !== 'QUEUED') {
          this.executeCommand('LREM', [pendingKey, '1', buildId]);
          this.zrem(`${prefix}:userqueued:${uid}`, [buildId]);
          continue;
        }
        const uActive = userCounts[uid] ?? 0;
        const aActive = archCounts[arch] ?? 0;
        const aMax = arch === 'esp32' ? maxEsp32 : maxAvr;
        if (uActive < maxUser && aActive < aMax) {
          this.executeCommand('LREM', [pendingKey, '1', buildId]);
          this.zrem(`${prefix}:userqueued:${uid}`, [buildId]);
          this.executeCommand('HSET', [
            jobMetaKey,
            'lifecycleState',
            'PREPARING',
            'status',
            'preparing',
            'startedAt',
            nowIso,
          ]);
          leaseMap.set(
            buildId,
            JSON.stringify({
              buildId,
              workerId,
              userId: uid,
              architecture: arch,
              leaseExpiresAtMs: nowMs + leaseTtlMs,
              startedAtMs: nowMs,
            })
          );
          const attemptsVal = Number.parseInt(metaMap?.get('attempts') ?? '0', 10) || 0;
          return JSON.stringify({
            claimed: true,
            buildId,
            jobJson: jobRaw,
            payloadJson: payloadRaw,
            startedAt: nowIso,
            attempts: attemptsVal,
          });
        }
      }
      return JSON.stringify({ claimed: false, reason: 'no_eligible_job' });
    }

    if (script.includes('-- ORIV_OP:HEARTBEAT')) {
      const [leasesKey] = keys;
      const [buildId, workerId, newExpiresRaw] = argv;
      const leaseMap = this.hashes.get(leasesKey);
      const raw = leaseMap?.get(buildId);
      if (!raw) return 0;
      const lease = JSON.parse(raw) as { workerId: string; leaseExpiresAtMs: number };
      if (lease.workerId !== workerId) return 0;
      lease.leaseExpiresAtMs = Number(newExpiresRaw);
      leaseMap!.set(buildId, JSON.stringify(lease));
      return 1;
    }

    if (script.includes('-- ORIV_OP:UPDATE_STAGE')) {
      const [jobMetaKey, leasesKey] = keys;
      const [buildId, nextState, nextStatus, workerId] = argv;
      const metaMap = this.hashes.get(jobMetaKey);
      const curState = metaMap?.get('lifecycleState');
      if (!curState) return JSON.stringify({ updated: false, reason: 'not_found' });
      if (
        ['COMPLETED', 'FAILED', 'CANCELLED', 'TIMED_OUT', 'RESOURCE_LIMIT_EXCEEDED'].includes(
          curState
        )
      ) {
        return JSON.stringify({ updated: false, reason: 'terminal', currentState: curState });
      }
      if (workerId !== '') {
        const leaseRaw = this.hashes.get(leasesKey)?.get(buildId);
        if (!leaseRaw) return JSON.stringify({ updated: false, reason: 'lease_missing' });
        const lease = JSON.parse(leaseRaw) as { workerId: string };
        if (lease.workerId !== workerId) {
          return JSON.stringify({ updated: false, reason: 'lease_owned_by_other' });
        }
      }
      this.executeCommand('HSET', [jobMetaKey, 'lifecycleState', nextState, 'status', nextStatus]);
      return JSON.stringify({ updated: true, lifecycleState: nextState, status: nextStatus });
    }

    if (script.includes('-- ORIV_OP:CANCEL')) {
      const [jobKey, jobMetaKey, jobLogsKey, pendingKey, leasesKey, cancelKey] = keys;
      const [buildId, userId, nowIso, prefix] = argv;
      const jobRaw = this.getString(jobKey);
      if (!jobRaw) {
        return JSON.stringify({ ok: false, status: 404, error: 'Build job not found.' });
      }
      let metaMap = this.hashes.get(jobMetaKey);
      let metaUser = metaMap?.get('userId');
      let metaState = metaMap?.get('lifecycleState');
      if (!metaUser) {
        const parsed = JSON.parse(jobRaw) as { userId: string; lifecycleState: string };
        metaUser = parsed.userId;
        metaState = parsed.lifecycleState;
      }
      if (metaUser !== userId) {
        return JSON.stringify({
          ok: false,
          status: 403,
          error: 'Forbidden: you do not own this build job.',
        });
      }
      if (
        metaState &&
        ['COMPLETED', 'FAILED', 'CANCELLED', 'TIMED_OUT', 'RESOURCE_LIMIT_EXCEEDED'].includes(
          metaState
        )
      ) {
        return JSON.stringify({ ok: true, alreadyTerminal: true });
      }
      this.executeCommand('LREM', [pendingKey, '0', buildId]);
      this.zrem(`${prefix}:userqueued:${userId}`, [buildId]);
      this.hashes.get(leasesKey)?.delete(buildId);
      this.setString(cancelKey, '1', 3600 * 1000);
      this.executeCommand('HSET', [
        jobMetaKey,
        'lifecycleState',
        'CANCELLED',
        'status',
        'cancelled',
        'failureCode',
        'BUILD_CANCELLED',
        'failureReason',
        'Build was cancelled by user.',
        'completedAt',
        nowIso,
      ]);
      metaMap = this.hashes.get(jobMetaKey);
      void metaMap;
      this.executeCommand('RPUSH', [jobLogsKey, '[queue] Build cancelled by user.']);
      this.executeCommand('LTRIM', [jobLogsKey, '0', '999']);
      return JSON.stringify({ ok: true, alreadyTerminal: false });
    }

    if (script.includes('-- ORIV_OP:FINALIZE')) {
      const [jobKey, jobMetaKey, jobLogsKey, payloadKey, pendingKey, leasesKey, dlqKey] = keys;
      const [
        buildId,
        workerId,
        nextState,
        nextStatus,
        finalJobJson,
        retryPayloadJson,
        hasVerifiedFlag,
        retryableFlag,
        dlqJson,
        failureCode,
        failureReason,
        completedAt,
        retryLogLine,
        userQueuedKey,
        nowMsRaw,
      ] = argv;
      const metaMap = this.hashes.get(jobMetaKey);
      const curState = metaMap?.get('lifecycleState');
      if (!curState) return JSON.stringify({ applied: false, outcome: 'not_found' });
      if (
        ['COMPLETED', 'FAILED', 'CANCELLED', 'TIMED_OUT', 'RESOURCE_LIMIT_EXCEEDED'].includes(
          curState
        )
      ) {
        const leaseRaw = this.hashes.get(leasesKey)?.get(buildId);
        if (leaseRaw && (JSON.parse(leaseRaw) as { workerId: string }).workerId === workerId) {
          this.hashes.get(leasesKey)?.delete(buildId);
        }
        return JSON.stringify({
          applied: false,
          outcome: 'already_terminal',
          currentState: curState,
        });
      }
      const leaseRaw = this.hashes.get(leasesKey)?.get(buildId);
      if (!leaseRaw) {
        return JSON.stringify({ applied: false, outcome: 'lease_lost', currentState: curState });
      }
      const lease = JSON.parse(leaseRaw) as { workerId: string };
      if (lease.workerId !== workerId) {
        return JSON.stringify({
          applied: false,
          outcome: 'lease_owned_by_other',
          currentState: curState,
        });
      }
      this.hashes.get(leasesKey)?.delete(buildId);
      if (nextState === 'COMPLETED' && hasVerifiedFlag !== '1') {
        return JSON.stringify({ applied: false, outcome: 'missing_artifacts' });
      }
      if (retryableFlag === '1' && nextState === 'FAILED' && retryPayloadJson !== '') {
        const curAtt = Number.parseInt(metaMap?.get('attempts') ?? '0', 10) || 0;
        const maxAtt = Number.parseInt(metaMap?.get('maxAttempts') ?? '0', 10) || 0;
        if (curAtt < maxAtt) {
          this.setString(payloadKey, retryPayloadJson, 21600 * 1000);
          this.executeCommand('HSET', [
            jobMetaKey,
            'lifecycleState',
            'QUEUED',
            'status',
            'queued',
            'failureCode',
            '',
            'failureReason',
            '',
            'completedAt',
            '',
            'attempts',
            String(curAtt + 1),
          ]);
          if (retryLogLine !== '') {
            this.executeCommand('RPUSH', [jobLogsKey, retryLogLine]);
            this.executeCommand('LTRIM', [jobLogsKey, '0', '999']);
          }
          this.executeCommand('RPUSH', [pendingKey, buildId]);
          this.zadd(userQueuedKey, Number(nowMsRaw), buildId);
          return JSON.stringify({ applied: true, outcome: 'retried' });
        }
      }
      this.setString(jobKey, finalJobJson, 21600 * 1000);
      this.executeCommand('HSET', [
        jobMetaKey,
        'lifecycleState',
        nextState,
        'status',
        nextStatus,
        'failureCode',
        failureCode,
        'failureReason',
        failureReason,
        'completedAt',
        completedAt,
      ]);
      this.lists.delete(jobLogsKey);
      let deadLettered = false;
      if (dlqJson !== '') {
        this.executeCommand('LPUSH', [dlqKey, dlqJson]);
        this.executeCommand('LTRIM', [dlqKey, '0', '199']);
        deadLettered = true;
      }
      return JSON.stringify({ applied: true, outcome: 'terminal', deadLettered });
    }

    if (script.includes('-- ORIV_OP:RECONCILE')) {
      const [leasesKey, pendingKey, dlqKey] = keys;
      const [prefix, nowMsRaw, staleTimeoutRaw, nowIso] = argv;
      const nowMs = Number(nowMsRaw);
      const staleTimeoutMs = Number(staleTimeoutRaw);
      const leaseMap = this.hashes.get(leasesKey);
      const actions: Array<Record<string, unknown>> = [];
      if (!leaseMap) return JSON.stringify(actions);

      for (const [buildId, rawLease] of Array.from(leaseMap.entries())) {
        let lease: { workerId?: string; leaseExpiresAtMs?: number; startedAtMs?: number };
        try {
          lease = JSON.parse(rawLease) as {
            workerId?: string;
            leaseExpiresAtMs?: number;
            startedAtMs?: number;
          };
        } catch {
          leaseMap.delete(buildId);
          continue;
        }
        const leaseExpires = Number(lease.leaseExpiresAtMs ?? 0);
        const startedAtMs = Number(lease.startedAtMs ?? 0);
        if (nowMs > leaseExpires || nowMs - startedAtMs > staleTimeoutMs) {
          if (!leaseMap.delete(buildId)) continue;
          const jobMetaKey = `${prefix}:jobmeta:${buildId}`;
          const jobLogsKey = `${prefix}:joblogs:${buildId}`;
          const payloadKey = `${prefix}:payload:${buildId}`;
          const metaMap = this.hashes.get(jobMetaKey);
          const st = metaMap?.get('lifecycleState');
          const uid = metaMap?.get('userId') ?? '';
          const projectId = metaMap?.get('projectId') ?? '';
          const arch = metaMap?.get('architecture') ?? 'avr';

          if (
            st &&
            !['COMPLETED', 'FAILED', 'CANCELLED', 'TIMED_OUT', 'RESOURCE_LIMIT_EXCEEDED'].includes(
              st
            )
          ) {
            const payloadRaw = this.getString(payloadKey);
            let attempts = Number.parseInt(metaMap?.get('attempts') ?? '', 10);
            let maxAttempts = Number.parseInt(metaMap?.get('maxAttempts') ?? '', 10);
            let hasPayload = false;
            if (payloadRaw) {
              try {
                const payload = JSON.parse(payloadRaw) as {
                  attempts?: number;
                  maxAttempts?: number;
                };
                hasPayload = true;
                if (!Number.isFinite(attempts)) attempts = Number(payload.attempts ?? 0);
                if (!Number.isFinite(maxAttempts)) maxAttempts = Number(payload.maxAttempts ?? 0);
              } catch {
                hasPayload = false;
              }
            }
            if (!Number.isFinite(attempts)) attempts = 0;
            if (!Number.isFinite(maxAttempts)) maxAttempts = 0;
            if (hasPayload && attempts < maxAttempts) {
              const nextAttempts = attempts + 1;
              const logMsg = `[recovery] Worker "${String(
                lease.workerId ?? 'unknown'
              )}" lease expired; re-queuing build (attempt ${nextAttempts + 1}/${maxAttempts + 1}).`;
              this.executeCommand('HSET', [
                jobMetaKey,
                'lifecycleState',
                'QUEUED',
                'status',
                'queued',
                'attempts',
                String(nextAttempts),
              ]);
              this.executeCommand('RPUSH', [jobLogsKey, logMsg]);
              this.executeCommand('LTRIM', [jobLogsKey, '0', '999']);
              this.executeCommand('RPUSH', [pendingKey, buildId]);
              this.zadd(`${prefix}:userqueued:${uid}`, nowMs, buildId);
              actions.push({
                buildId,
                workerId: lease.workerId,
                retried: true,
                nextAttempts,
                logMsg,
              });
            } else {
              const failReason =
                'Compiler worker lease expired without heartbeat (recovered as failed after exhausting retry budget).';
              this.executeCommand('HSET', [
                jobMetaKey,
                'lifecycleState',
                'FAILED',
                'status',
                'failed',
                'failureCode',
                'WORKER_CRASH_RECOVERED',
                'failureReason',
                failReason,
                'completedAt',
                nowIso,
              ]);
              this.executeCommand('RPUSH', [jobLogsKey, `[recovery] ${failReason}`]);
              this.executeCommand('LTRIM', [jobLogsKey, '0', '999']);
              const dlqEntry = JSON.stringify({
                buildId,
                userId: uid,
                projectId,
                architecture: arch,
                attempts,
                failureCode: 'WORKER_CRASH_RECOVERED',
                failureReason: failReason,
                failedAt: nowIso,
              });
              this.executeCommand('LPUSH', [dlqKey, dlqEntry]);
              this.executeCommand('LTRIM', [dlqKey, '0', '199']);
              actions.push({
                buildId,
                workerId: lease.workerId,
                retried: false,
                logMsg: `[recovery] ${failReason}`,
              });
            }
          }
        }
      }
      return JSON.stringify(actions);
    }

    if (script.includes('-- ORIV_OP:PUBLISH_EVENT')) {
      const [seqKey, eventsKey] = keys;
      const [buildId, timestamp, payloadJson, maxEventsRaw, ttlSecRaw] = argv;
      const seq = Number(this.executeCommand('INCR', [seqKey]));
      this.setExpiry(seqKey, Number(ttlSecRaw));
      const evt = JSON.parse(payloadJson) as Record<string, unknown>;
      evt.seq = seq;
      evt.buildId = buildId;
      evt.timestamp = timestamp;
      const encoded = JSON.stringify(evt);
      this.zadd(eventsKey, seq, encoded);
      this.executeCommand('ZREMRANGEBYRANK', [eventsKey, '0', String(-(Number(maxEventsRaw) + 1))]);
      return encoded;
    }

    return new Error('ERR unsupported EVAL script in RESP2 test server');
  }
}
