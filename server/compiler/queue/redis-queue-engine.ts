import crypto from 'node:crypto';
import type {
  BuildJobRecord,
  BuildLifecycleState,
  BuildStreamEvent,
  CreateBuildRequestInput,
} from '@/features/compiler/types/compiler.types';
import {
  isTerminalLifecycleState,
  lifecycleStateToLegacyStatus,
} from '@/server/compiler/core/lifecycle';
import { logStructured } from '@/server/observability/logger';
import { metricsCollector } from '@/server/observability/metrics';
import {
  buildRedisConnectionOptions,
  RedisRespClient,
  type RedisClientLike,
  type RedisPubSubSubscription,
} from './redis-client';

export interface QueuedBuildPayload {
  buildId: string;
  userId: string;
  input: CreateBuildRequestInput;
  fqbn: string;
  processorId: string;
  mcu: string;
  clockFrequency: string;
  flashSize: string;
  flashMode?: string;
  architecture: 'avr' | 'esp32';
  attempts: number;
  maxAttempts: number;
  enqueuedAtMs: number;
}

export interface JobLeaseRecord {
  buildId: string;
  workerId: string;
  userId: string;
  architecture: 'avr' | 'esp32';
  leaseExpiresAtMs: number;
  startedAtMs: number;
}

export interface DeadLetterRecord {
  buildId: string;
  userId: string;
  projectId: string;
  architecture: string;
  attempts: number;
  failureCode: string;
  failureReason: string;
  failedAt: string;
}

export interface WorkerHeartbeatInfo {
  workerId: string;
  isolationMode: 'container' | 'local-isolated' | 'mock';
  providerId: string;
  architectures: Array<'avr' | 'esp32'>;
  workerImage?: string;
  manifestVerified: boolean;
  activeJobs: number;
  lastHeartbeatAt: string;
  expiresAtMs: number;
}

export interface RedisEnqueueParams {
  job: BuildJobRecord;
  payload: QueuedBuildPayload;
  fingerprint: string;
  idempotencyKey?: string;
  rateLimitWindowMs: number;
  rateLimitMaxBuilds: number;
  maxQueuedGlobal: number;
  maxUserQueued: number;
  idempotencyTtlSec: number;
  jobTtlSec: number;
  nowMs?: number;
}

export type RedisEnqueueOutcome =
  | { ok: true; job: BuildJobRecord; deduplicated: boolean }
  | { ok: false; status: number; code: string; error: string; retryAfterSec?: number };

export interface RedisClaimParams {
  workerId: string;
  maxGlobalConcurrent: number;
  maxUserConcurrent: number;
  maxArchConcurrent: Record<'avr' | 'esp32', number>;
  leaseTtlMs: number;
  nowMs?: number;
}

export interface RedisQueueMetrics {
  activeTotal: number;
  queuedTotal: number;
  dlqTotal: number;
  activeByArchitecture: Record<string, number>;
  activeUserCounts: Record<string, number>;
  redisLatencyMs: number;
}

/**
 * NOTE ON HIGH-01 (Redis Lua cjson empty-array safety):
 * Redis Lua scripts NEVER call `cjson.encode()` on `BuildJobRecord`.
 * TypeScript serializes `BuildJobRecord` into `{prefix}:job:{buildId}` via `JSON.stringify()`.
 * Lua mutates ONLY flat scalar fields in `{prefix}:jobmeta:{buildId}` (Redis Hash) and
 * log lines in `{prefix}:joblogs:{buildId}` (Redis List), preserving all empty and nested JSON arrays.
 */

const LUA_ENQUEUE_SCRIPT = `-- ORIV_OP:ENQUEUE
local idemKey = KEYS[1]
local activeFpKey = KEYS[2]
local rateKey = KEYS[3]
local pendingKey = KEYS[4]
local userQueuedKey = KEYS[5]
local jobKey = KEYS[6]
local jobMetaKey = KEYS[7]
local payloadKey = KEYS[8]
local userBuildsKey = KEYS[9]

local buildId = ARGV[1]
local userId = ARGV[2]
local nowMs = tonumber(ARGV[3])
local rateWindowMs = tonumber(ARGV[4])
local rateMax = tonumber(ARGV[5])
local maxQueuedGlobal = tonumber(ARGV[6])
local maxUserQueued = tonumber(ARGV[7])
local idemTtlSec = tonumber(ARGV[8])
local jobTtlSec = tonumber(ARGV[9])
local jobJson = ARGV[10]
local payloadJson = ARGV[11]
local hasIdemKey = ARGV[12] == '1'
local prefix = ARGV[13]
local projectId = ARGV[14]
local architecture = ARGV[15]
local attempts = ARGV[16] or '0'
local maxAttempts = ARGV[17] or '1'

if hasIdemKey then
  local existingId = redis.call('GET', idemKey)
  if existingId then
    local existingJob = redis.call('GET', prefix .. ':job:' .. existingId)
    if existingJob then
      return cjson.encode({ ok = true, deduplicated = true, existingId = existingId })
    end
  end
end

local existingFpId = redis.call('GET', activeFpKey)
if existingFpId then
  local st = redis.call('HGET', prefix .. ':jobmeta:' .. existingFpId, 'lifecycleState')
  if st and st ~= 'COMPLETED' and st ~= 'FAILED' and st ~= 'CANCELLED' and st ~= 'TIMED_OUT' and st ~= 'RESOURCE_LIMIT_EXCEEDED' then
    local existingFpJob = redis.call('GET', prefix .. ':job:' .. existingFpId)
    if existingFpJob then
      return cjson.encode({ ok = true, deduplicated = true, existingId = existingFpId })
    end
  end
end

local windowStart = nowMs - rateWindowMs
redis.call('ZREMRANGEBYSCORE', rateKey, '-inf', windowStart)
local recentCount = redis.call('ZCARD', rateKey)
if recentCount >= rateMax then
  local oldest = redis.call('ZRANGE', rateKey, 0, 0, 'WITHSCORES')
  local oldestScore = nowMs
  if oldest and #oldest >= 2 then
    oldestScore = tonumber(oldest[2]) or nowMs
  end
  local retrySec = math.max(1, math.ceil((rateWindowMs - (nowMs - oldestScore)) / 1000))
  return cjson.encode({ ok = false, status = 429, code = 'RATE_LIMITED', retryAfterSec = retrySec })
end

local globalQueued = redis.call('LLEN', pendingKey)
if globalQueued >= maxQueuedGlobal then
  return cjson.encode({ ok = false, status = 429, code = 'QUEUE_FULL' })
end

local userQueued = redis.call('ZCARD', userQueuedKey)
if userQueued >= maxUserQueued then
  return cjson.encode({ ok = false, status = 429, code = 'USER_QUEUE_LIMIT_REACHED', userQueued = userQueued })
end

redis.call('ZADD', rateKey, nowMs, buildId .. ':' .. tostring(nowMs))
redis.call('EXPIRE', rateKey, math.ceil(rateWindowMs / 1000) + 60)

redis.call('SET', jobKey, jobJson, 'EX', jobTtlSec)
redis.call('HSET', jobMetaKey,
  'buildId', buildId,
  'userId', userId,
  'projectId', projectId,
  'architecture', architecture,
  'lifecycleState', 'QUEUED',
  'status', 'queued',
  'attempts', attempts,
  'maxAttempts', maxAttempts
)
redis.call('EXPIRE', jobMetaKey, jobTtlSec)
redis.call('SET', payloadKey, payloadJson, 'EX', jobTtlSec)
redis.call('RPUSH', pendingKey, buildId)
redis.call('ZADD', userQueuedKey, nowMs, buildId)
redis.call('EXPIRE', userQueuedKey, jobTtlSec)
redis.call('ZADD', userBuildsKey, nowMs, buildId)
redis.call('ZREMRANGEBYRANK', userBuildsKey, 0, -101)
redis.call('EXPIRE', userBuildsKey, 86400)

redis.call('SET', activeFpKey, buildId, 'EX', idemTtlSec)
if hasIdemKey then
  redis.call('SET', idemKey, buildId, 'EX', idemTtlSec)
end

return cjson.encode({ ok = true, deduplicated = false, existingId = buildId })
`;

const LUA_CLAIM_SCRIPT = `-- ORIV_OP:CLAIM
local pendingKey = KEYS[1]
local leasesKey = KEYS[2]
local prefix = ARGV[1]
local workerId = ARGV[2]
local nowMs = tonumber(ARGV[3])
local leaseTtlMs = tonumber(ARGV[4])
local maxGlobal = tonumber(ARGV[5])
local maxUser = tonumber(ARGV[6])
local maxAvr = tonumber(ARGV[7])
local maxEsp32 = tonumber(ARGV[8])
local nowIso = ARGV[9]

local rawLeases = redis.call('HGETALL', leasesKey)
local activeGlobal = 0
local userCounts = {}
local archCounts = { avr = 0, esp32 = 0 }

for i = 1, #rawLeases, 2 do
  local lease = cjson.decode(rawLeases[i + 1])
  activeGlobal = activeGlobal + 1
  local u = lease['userId'] or ''
  local a = lease['architecture'] or 'avr'
  userCounts[u] = (userCounts[u] or 0) + 1
  archCounts[a] = (archCounts[a] or 0) + 1
end

if activeGlobal >= maxGlobal then
  return cjson.encode({ claimed = false, reason = 'global_capacity' })
end

local pendingIds = redis.call('LRANGE', pendingKey, 0, 49)
for _, buildId in ipairs(pendingIds) do
  local jobKey = prefix .. ':job:' .. buildId
  local jobMetaKey = prefix .. ':jobmeta:' .. buildId
  local payloadKey = prefix .. ':payload:' .. buildId
  local jobJson = redis.call('GET', jobKey)
  local payloadJson = redis.call('GET', payloadKey)
  local st = redis.call('HGET', jobMetaKey, 'lifecycleState')
  local uid = redis.call('HGET', jobMetaKey, 'userId')
  local arch = redis.call('HGET', jobMetaKey, 'architecture')
  local attemptsStr = redis.call('HGET', jobMetaKey, 'attempts')

  if not jobJson or not payloadJson or not st then
    redis.call('LREM', pendingKey, 1, buildId)
  elseif st ~= 'QUEUED' then
    redis.call('LREM', pendingKey, 1, buildId)
    if uid then
      redis.call('ZREM', prefix .. ':userqueued:' .. uid, buildId)
    end
  else
    uid = uid or ''
    arch = arch or 'avr'
    local uActive = userCounts[uid] or 0
    local aActive = archCounts[arch] or 0
    local aMax = maxAvr
    if arch == 'esp32' then aMax = maxEsp32 end

    if uActive < maxUser and aActive < aMax then
      redis.call('LREM', pendingKey, 1, buildId)
      redis.call('ZREM', prefix .. ':userqueued:' .. uid, buildId)

      redis.call('HSET', jobMetaKey,
        'lifecycleState', 'PREPARING',
        'status', 'preparing',
        'startedAt', nowIso
      )
      redis.call('EXPIRE', jobMetaKey, 21600)

      local leaseObj = {
        buildId = buildId,
        workerId = workerId,
        userId = uid,
        architecture = arch,
        leaseExpiresAtMs = nowMs + leaseTtlMs,
        startedAtMs = nowMs
      }
      redis.call('HSET', leasesKey, buildId, cjson.encode(leaseObj))

      return cjson.encode({
        claimed = true,
        buildId = buildId,
        jobJson = jobJson,
        payloadJson = payloadJson,
        startedAt = nowIso,
        attempts = tonumber(attemptsStr) or 0
      })
    end
  end
end

return cjson.encode({ claimed = false, reason = 'no_eligible_job' })
`;

const LUA_HEARTBEAT_SCRIPT = `-- ORIV_OP:HEARTBEAT
local leasesKey = KEYS[1]
local buildId = ARGV[1]
local workerId = ARGV[2]
local newExpiresMs = tonumber(ARGV[3])

local raw = redis.call('HGET', leasesKey, buildId)
if not raw then
  return 0
end
local lease = cjson.decode(raw)
if lease['workerId'] ~= workerId then
  return 0
end
lease['leaseExpiresAtMs'] = newExpiresMs
redis.call('HSET', leasesKey, buildId, cjson.encode(lease))
return 1
`;

const LUA_UPDATE_STAGE_SCRIPT = `-- ORIV_OP:UPDATE_STAGE
local jobMetaKey = KEYS[1]
local leasesKey = KEYS[2]
local buildId = ARGV[1]
local nextState = ARGV[2]
local nextStatus = ARGV[3]
local workerId = ARGV[4]

local curState = redis.call('HGET', jobMetaKey, 'lifecycleState')
if not curState then
  return cjson.encode({ updated = false, reason = 'not_found' })
end
if curState == 'COMPLETED' or curState == 'FAILED' or curState == 'CANCELLED' or curState == 'TIMED_OUT' or curState == 'RESOURCE_LIMIT_EXCEEDED' then
  return cjson.encode({ updated = false, reason = 'terminal', currentState = curState })
end

if workerId ~= '' then
  local leaseRaw = redis.call('HGET', leasesKey, buildId)
  if not leaseRaw then
    return cjson.encode({ updated = false, reason = 'lease_missing' })
  end
  local lease = cjson.decode(leaseRaw)
  if lease['workerId'] ~= workerId then
    return cjson.encode({ updated = false, reason = 'lease_owned_by_other' })
  end
end

redis.call('HSET', jobMetaKey, 'lifecycleState', nextState, 'status', nextStatus)
return cjson.encode({ updated = true, lifecycleState = nextState, status = nextStatus })
`;

const LUA_CANCEL_SCRIPT = `-- ORIV_OP:CANCEL
local jobKey = KEYS[1]
local jobMetaKey = KEYS[2]
local jobLogsKey = KEYS[3]
local pendingKey = KEYS[4]
local leasesKey = KEYS[5]
local cancelKey = KEYS[6]

local buildId = ARGV[1]
local userId = ARGV[2]
local nowIso = ARGV[3]
local prefix = ARGV[4]

local jobJson = redis.call('GET', jobKey)
if not jobJson then
  return cjson.encode({ ok = false, status = 404, error = 'Build job not found.' })
end

local metaUser = redis.call('HGET', jobMetaKey, 'userId')
local metaState = redis.call('HGET', jobMetaKey, 'lifecycleState')
if not metaUser then
  local parsed = cjson.decode(jobJson)
  metaUser = parsed['userId']
  metaState = parsed['lifecycleState']
end

if metaUser ~= userId then
  return cjson.encode({ ok = false, status = 403, error = 'Forbidden: you do not own this build job.' })
end

if metaState == 'COMPLETED' or metaState == 'FAILED' or metaState == 'CANCELLED' or metaState == 'TIMED_OUT' or metaState == 'RESOURCE_LIMIT_EXCEEDED' then
  return cjson.encode({ ok = true, alreadyTerminal = true })
end

redis.call('LREM', pendingKey, 0, buildId)
redis.call('ZREM', prefix .. ':userqueued:' .. userId, buildId)
redis.call('HDEL', leasesKey, buildId)
redis.call('SET', cancelKey, '1', 'EX', 3600)

redis.call('HSET', jobMetaKey,
  'lifecycleState', 'CANCELLED',
  'status', 'cancelled',
  'failureCode', 'BUILD_CANCELLED',
  'failureReason', 'Build was cancelled by user.',
  'completedAt', nowIso
)
redis.call('EXPIRE', jobMetaKey, 21600)
redis.call('RPUSH', jobLogsKey, '[queue] Build cancelled by user.')
redis.call('LTRIM', jobLogsKey, 0, 999)
redis.call('EXPIRE', jobLogsKey, 21600)

return cjson.encode({ ok = true, alreadyTerminal = false })
`;

const LUA_FINALIZE_SCRIPT = `-- ORIV_OP:FINALIZE
local jobKey = KEYS[1]
local jobMetaKey = KEYS[2]
local jobLogsKey = KEYS[3]
local payloadKey = KEYS[4]
local pendingKey = KEYS[5]
local leasesKey = KEYS[6]
local dlqKey = KEYS[7]

local buildId = ARGV[1]
local workerId = ARGV[2]
local nextState = ARGV[3]
local nextStatus = ARGV[4]
local finalJobJson = ARGV[5]
local retryPayloadJson = ARGV[6]
local hasVerifiedArtifacts = ARGV[7] == '1'
local retryableFailure = ARGV[8] == '1'
local dlqJson = ARGV[9]
local failureCode = ARGV[10]
local failureReason = ARGV[11]
local completedAt = ARGV[12]
local retryLogLine = ARGV[13]
local userQueuedKey = ARGV[14]
local nowMs = tonumber(ARGV[15])

local curState = redis.call('HGET', jobMetaKey, 'lifecycleState')
if not curState then
  return cjson.encode({ applied = false, outcome = 'not_found' })
end

if curState == 'COMPLETED' or curState == 'FAILED' or curState == 'CANCELLED' or curState == 'TIMED_OUT' or curState == 'RESOURCE_LIMIT_EXCEEDED' then
  local leaseRaw = redis.call('HGET', leasesKey, buildId)
  if leaseRaw then
    local lease = cjson.decode(leaseRaw)
    if lease['workerId'] == workerId then
      redis.call('HDEL', leasesKey, buildId)
    end
  end
  return cjson.encode({ applied = false, outcome = 'already_terminal', currentState = curState })
end

local leaseRaw = redis.call('HGET', leasesKey, buildId)
if not leaseRaw then
  return cjson.encode({ applied = false, outcome = 'lease_lost', currentState = curState })
end
local lease = cjson.decode(leaseRaw)
if lease['workerId'] ~= workerId then
  return cjson.encode({ applied = false, outcome = 'lease_owned_by_other', currentState = curState })
end

redis.call('HDEL', leasesKey, buildId)

if nextState == 'COMPLETED' and not hasVerifiedArtifacts then
  return cjson.encode({ applied = false, outcome = 'missing_artifacts' })
end

if retryableFailure and nextState == 'FAILED' and retryPayloadJson ~= '' then
  local curAttempts = tonumber(redis.call('HGET', jobMetaKey, 'attempts')) or 0
  local maxAttempts = tonumber(redis.call('HGET', jobMetaKey, 'maxAttempts')) or 0
  if curAttempts < maxAttempts then
    redis.call('SET', payloadKey, retryPayloadJson, 'EX', 21600)
    redis.call('HSET', jobMetaKey,
      'lifecycleState', 'QUEUED',
      'status', 'queued',
      'failureCode', '',
      'failureReason', '',
      'completedAt', '',
      'attempts', tostring(curAttempts + 1)
    )
    redis.call('EXPIRE', jobMetaKey, 21600)
    if retryLogLine ~= '' then
      redis.call('RPUSH', jobLogsKey, retryLogLine)
      redis.call('LTRIM', jobLogsKey, 0, 999)
      redis.call('EXPIRE', jobLogsKey, 21600)
    end
    redis.call('RPUSH', pendingKey, buildId)
    redis.call('ZADD', userQueuedKey, nowMs, buildId)
    redis.call('EXPIRE', userQueuedKey, 21600)
    return cjson.encode({ applied = true, outcome = 'retried' })
  end
end

redis.call('SET', jobKey, finalJobJson, 'EX', 21600)
redis.call('HSET', jobMetaKey,
  'lifecycleState', nextState,
  'status', nextStatus,
  'failureCode', failureCode,
  'failureReason', failureReason,
  'completedAt', completedAt
)
redis.call('EXPIRE', jobMetaKey, 21600)
redis.call('DEL', jobLogsKey)

local deadLettered = false
if dlqJson ~= '' then
  redis.call('LPUSH', dlqKey, dlqJson)
  redis.call('LTRIM', dlqKey, 0, 199)
  deadLettered = true
end

return cjson.encode({ applied = true, outcome = 'terminal', deadLettered = deadLettered })
`;

const LUA_RECONCILE_SCRIPT = `-- ORIV_OP:RECONCILE
local leasesKey = KEYS[1]
local pendingKey = KEYS[2]
local dlqKey = KEYS[3]

local prefix = ARGV[1]
local nowMs = tonumber(ARGV[2])
local staleJobTimeoutMs = tonumber(ARGV[3])
local nowIso = ARGV[4]

local rawLeases = redis.call('HGETALL', leasesKey)
local actions = {}

for i = 1, #rawLeases, 2 do
  local buildId = rawLeases[i]
  local rawLease = rawLeases[i + 1]
  local okLease, lease = pcall(cjson.decode, rawLease)
  if not okLease or type(lease) ~= 'table' then
    redis.call('HDEL', leasesKey, buildId)
  else
    local leaseExpires = tonumber(lease['leaseExpiresAtMs']) or 0
    local startedAtMs = tonumber(lease['startedAtMs']) or 0
    if nowMs > leaseExpires or (nowMs - startedAtMs) > staleJobTimeoutMs then
      local removed = redis.call('HDEL', leasesKey, buildId)
      if removed == 1 then
        local jobMetaKey = prefix .. ':jobmeta:' .. buildId
        local jobLogsKey = prefix .. ':joblogs:' .. buildId
        local payloadKey = prefix .. ':payload:' .. buildId
        local st = redis.call('HGET', jobMetaKey, 'lifecycleState')
        local uid = redis.call('HGET', jobMetaKey, 'userId') or ''
        local projectId = redis.call('HGET', jobMetaKey, 'projectId') or ''
        local arch = redis.call('HGET', jobMetaKey, 'architecture') or 'avr'

        if st and st ~= 'COMPLETED' and st ~= 'FAILED' and st ~= 'CANCELLED' and st ~= 'TIMED_OUT' and st ~= 'RESOURCE_LIMIT_EXCEEDED' then
          local payloadRaw = redis.call('GET', payloadKey)
          local metaAttempts = redis.call('HGET', jobMetaKey, 'attempts')
          local metaMaxAttempts = redis.call('HGET', jobMetaKey, 'maxAttempts')
          local attempts = tonumber(metaAttempts)
          local maxAttempts = tonumber(metaMaxAttempts)
          local hasPayload = false
          if payloadRaw then
            local okP, payload = pcall(cjson.decode, payloadRaw)
            if okP and type(payload) == 'table' then
              hasPayload = true
              if not attempts then attempts = tonumber(payload['attempts']) or 0 end
              if not maxAttempts then maxAttempts = tonumber(payload['maxAttempts']) or 0 end
            end
          end
          attempts = attempts or 0
          maxAttempts = maxAttempts or 0

          if hasPayload and attempts < maxAttempts then
            local nextAttempts = attempts + 1
            local logMsg = '[recovery] Worker "' .. tostring(lease['workerId'] or 'unknown') .. '" lease expired; re-queuing build (attempt ' .. tostring(nextAttempts + 1) .. '/' .. tostring(maxAttempts + 1) .. ').'
            redis.call('HSET', jobMetaKey,
              'lifecycleState', 'QUEUED',
              'status', 'queued',
              'attempts', tostring(nextAttempts)
            )
            redis.call('EXPIRE', jobMetaKey, 21600)
            redis.call('RPUSH', jobLogsKey, logMsg)
            redis.call('LTRIM', jobLogsKey, 0, 999)
            redis.call('EXPIRE', jobLogsKey, 21600)
            redis.call('RPUSH', pendingKey, buildId)
            redis.call('ZADD', prefix .. ':userqueued:' .. uid, nowMs, buildId)
            redis.call('EXPIRE', prefix .. ':userqueued:' .. uid, 21600)
            table.insert(actions, {
              buildId = buildId,
              workerId = lease['workerId'],
              retried = true,
              nextAttempts = nextAttempts,
              logMsg = logMsg
            })
          else
            local failReason = 'Compiler worker lease expired without heartbeat (recovered as failed after exhausting retry budget).'
            redis.call('HSET', jobMetaKey,
              'lifecycleState', 'FAILED',
              'status', 'failed',
              'failureCode', 'WORKER_CRASH_RECOVERED',
              'failureReason', failReason,
              'completedAt', nowIso
            )
            redis.call('EXPIRE', jobMetaKey, 21600)
            redis.call('RPUSH', jobLogsKey, '[recovery] ' .. failReason)
            redis.call('LTRIM', jobLogsKey, 0, 999)
            redis.call('EXPIRE', jobLogsKey, 21600)
            local dlqEntry = cjson.encode({
              buildId = buildId,
              userId = uid,
              projectId = projectId,
              architecture = arch,
              attempts = attempts,
              failureCode = 'WORKER_CRASH_RECOVERED',
              failureReason = failReason,
              failedAt = nowIso
            })
            redis.call('LPUSH', dlqKey, dlqEntry)
            redis.call('LTRIM', dlqKey, 0, 199)
            table.insert(actions, {
              buildId = buildId,
              workerId = lease['workerId'],
              retried = false,
              logMsg = '[recovery] ' .. failReason
            })
          end
        end
      end
    end
  end
end

return cjson.encode(actions)
`;

const LUA_PUBLISH_EVENT_SCRIPT = `-- ORIV_OP:PUBLISH_EVENT
local seqKey = KEYS[1]
local eventsKey = KEYS[2]
local buildId = ARGV[1]
local timestamp = ARGV[2]
local payloadJson = ARGV[3]
local maxEvents = tonumber(ARGV[4])
local ttlSec = tonumber(ARGV[5])

local seq = redis.call('INCR', seqKey)
redis.call('EXPIRE', seqKey, ttlSec)

-- Preserve nested empty JSON arrays inside payloadJson (never call cjson.encode on decoded payload)
local prefixJson = '{"seq":' .. tostring(seq) .. ',"buildId":' .. cjson.encode(buildId) .. ',"timestamp":' .. cjson.encode(timestamp)
local trimmed = string.gsub(payloadJson, '^%s*{%s*', '')
local encoded
if string.match(trimmed, '^}') then
  encoded = prefixJson .. '}'
else
  encoded = prefixJson .. ',' .. trimmed
end

redis.call('ZADD', eventsKey, seq, encoded)
redis.call('ZREMRANGEBYRANK', eventsKey, 0, -(maxEvents + 1))
redis.call('EXPIRE', eventsKey, ttlSec)

return encoded
`;

export type RedisClientFactory = (
  env: Record<string, string | undefined>
) => RedisClientLike | null;

let testRedisClientFactory: RedisClientFactory | null = null;
let testSubscriberOverride: (() => RedisPubSubSubscription) | null = null;

export function setRedisClientFactoryForTesting(
  factory: RedisClientFactory | null,
  subscriberFactory?: (() => RedisPubSubSubscription) | null
): void {
  if (
    (factory !== null || subscriberFactory != null) &&
    process.env.NODE_ENV !== 'test' &&
    process.env.ORIV_ALLOW_TEST_PROVIDERS !== '1'
  ) {
    throw new Error('Redis client factory overrides are restricted to test environments.');
  }
  testRedisClientFactory = factory;
  testSubscriberOverride = subscriberFactory ?? null;
}

function hydrateJobRecord(
  rawJson: string,
  meta: Record<string, string>,
  extraLogs: string[]
): BuildJobRecord | null {
  let job: BuildJobRecord;
  try {
    job = JSON.parse(rawJson) as BuildJobRecord;
  } catch {
    return null;
  }

  // Ensure canonical array properties remain arrays regardless of upstream state
  if (!Array.isArray(job.diagnostics)) job.diagnostics = [];
  if (!Array.isArray(job.artifacts)) job.artifacts = [];
  if (!Array.isArray(job.libraries)) job.libraries = [];
  if (!Array.isArray(job.logs)) job.logs = [];

  if (meta.lifecycleState) {
    job.lifecycleState = meta.lifecycleState as BuildLifecycleState;
  }
  if (meta.status) {
    job.status = meta.status as BuildJobRecord['status'];
  }
  if (meta.startedAt) {
    job.startedAt = meta.startedAt;
  }
  if (meta.completedAt !== undefined) {
    job.completedAt = meta.completedAt || undefined;
  }
  if (meta.failureCode !== undefined) {
    job.failureCode = meta.failureCode || undefined;
  }
  if (meta.failureReason !== undefined) {
    job.failureReason = meta.failureReason || undefined;
  }

  for (const line of extraLogs) {
    if (job.logs.length < 1000 && !job.logs.includes(line)) {
      job.logs.push(line);
    }
  }

  return job;
}

export class RedisDistributedQueueEngine {
  readonly prefix: string;
  private readonly env: Record<string, string | undefined>;
  private client: RedisClientLike | null = null;
  private subscriber: RedisPubSubSubscription | null = null;

  constructor(env: Record<string, string | undefined> = process.env) {
    this.env = env;
    this.prefix = env.ORIV_BULLMQ_PREFIX?.trim() || 'oriv:builds';
  }

  private getOrCreateClient(): RedisClientLike {
    if (this.client) return this.client;
    if (testRedisClientFactory) {
      const injected = testRedisClientFactory(this.env);
      if (!injected) {
        throw new Error('QUEUE_BACKEND_UNCONFIGURED: Test Redis client factory returned null.');
      }
      this.client = injected;
      return injected;
    }
    const connOpts = buildRedisConnectionOptions(this.env);
    if (!connOpts) {
      throw new Error('QUEUE_BACKEND_UNCONFIGURED: ORIV_REDIS_URL / REDIS_URL is missing or invalid.');
    }
    this.client = new RedisRespClient(connOpts);
    return this.client;
  }

  private getOrCreateSubscriber(): RedisPubSubSubscription | null {
    if (this.subscriber) return this.subscriber;
    if (testSubscriberOverride) {
      this.subscriber = testSubscriberOverride();
      return this.subscriber;
    }
    const connOpts = buildRedisConnectionOptions(this.env);
    if (!connOpts) return null;
    const base = new RedisRespClient(connOpts);
    this.subscriber = base.createSubscriber();
    return this.subscriber;
  }

  async close(): Promise<void> {
    if (this.subscriber) {
      await this.subscriber.close().catch(() => {});
      this.subscriber = null;
    }
    if (this.client) {
      await this.client.close().catch(() => {});
      this.client = null;
    }
  }

  async ping(): Promise<{ ok: boolean; latencyMs: number; reason?: string }> {
    const start = Date.now();
    try {
      const client = this.getOrCreateClient();
      const pong = await client.ping();
      return {
        ok: pong.toUpperCase() === 'PONG',
        latencyMs: Date.now() - start,
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        reason: err instanceof Error ? err.message : 'Redis PING failed.',
      };
    }
  }

  async enqueue(params: RedisEnqueueParams): Promise<RedisEnqueueOutcome> {
    const client = this.getOrCreateClient();
    const nowMs = params.nowMs ?? Date.now();
    const idemKey = params.idempotencyKey
      ? `${this.prefix}:idem:${params.job.userId}:${params.job.projectId}:${params.idempotencyKey}`
      : `${this.prefix}:idem:__none__`;

    const keys = [
      idemKey,
      `${this.prefix}:activefp:${params.job.userId}:${params.fingerprint}`,
      `${this.prefix}:ratelimit:${params.job.userId}`,
      `${this.prefix}:pending`,
      `${this.prefix}:userqueued:${params.job.userId}`,
      `${this.prefix}:job:${params.job.buildId}`,
      `${this.prefix}:jobmeta:${params.job.buildId}`,
      `${this.prefix}:payload:${params.job.buildId}`,
      `${this.prefix}:user:${params.job.userId}:builds`,
    ];

    const args = [
      params.job.buildId,
      params.job.userId,
      nowMs,
      params.rateLimitWindowMs,
      params.rateLimitMaxBuilds,
      params.maxQueuedGlobal,
      params.maxUserQueued,
      params.idempotencyTtlSec,
      params.jobTtlSec,
      JSON.stringify(params.job),
      JSON.stringify(params.payload),
      params.idempotencyKey ? '1' : '0',
      this.prefix,
      params.job.projectId,
      params.job.architecture,
      params.payload.attempts,
      params.payload.maxAttempts,
    ];

    const rawReply = await client.eval(LUA_ENQUEUE_SCRIPT, keys, args);
    const parsed = JSON.parse(String(rawReply)) as {
      ok: boolean;
      deduplicated?: boolean;
      existingId?: string;
      status?: number;
      code?: string;
      retryAfterSec?: number;
      userQueued?: number;
    };

    if (!parsed.ok) {
      if (parsed.code === 'RATE_LIMITED') {
        return {
          ok: false,
          status: 429,
          code: 'RATE_LIMITED',
          retryAfterSec: parsed.retryAfterSec ?? 60,
          error: `Build rate limit exceeded (max ${params.rateLimitMaxBuilds} builds per 5 minutes). Try again in ${parsed.retryAfterSec ?? 60}s.`,
        };
      }
      if (parsed.code === 'USER_QUEUE_LIMIT_REACHED') {
        return {
          ok: false,
          status: 429,
          code: 'USER_QUEUE_LIMIT_REACHED',
          error: `You already have ${parsed.userQueued ?? params.maxUserQueued} queued builds. Wait for a build to finish or cancel one before submitting another.`,
        };
      }
      return {
        ok: false,
        status: 429,
        code: parsed.code ?? 'QUEUE_FULL',
        error: 'Firmware build queue is currently full. Please retry in a few seconds.',
      };
    }

    const job = parsed.deduplicated
      ? (await this.getJob(parsed.existingId!)) ?? params.job
      : params.job;

    if (!parsed.deduplicated) {
      await this.publishEvent(job.buildId, {
        type: 'status',
        lifecycleState: 'QUEUED',
        status: 'queued',
      });
      await this.publishEvent(job.buildId, {
        type: 'log',
        stream: 'system',
        line: job.logs[0] ?? `[queue] Enqueued build ${job.buildId}`,
      });
    }

    metricsCollector.recordBuildEnqueued(job.architecture, Boolean(parsed.deduplicated));
    return { ok: true, job, deduplicated: Boolean(parsed.deduplicated) };
  }

  async claimNextJob(
    params: RedisClaimParams
  ): Promise<{ claimed: false } | { claimed: true; job: BuildJobRecord; payload: QueuedBuildPayload }> {
    const client = this.getOrCreateClient();
    const nowMs = params.nowMs ?? Date.now();
    const rawReply = await client.eval(
      LUA_CLAIM_SCRIPT,
      [`${this.prefix}:pending`, `${this.prefix}:active:leases`],
      [
        this.prefix,
        params.workerId,
        nowMs,
        params.leaseTtlMs,
        params.maxGlobalConcurrent,
        params.maxUserConcurrent,
        params.maxArchConcurrent.avr,
        params.maxArchConcurrent.esp32,
        new Date(nowMs).toISOString(),
      ]
    );

    const parsed = JSON.parse(String(rawReply)) as {
      claimed: boolean;
      buildId?: string;
      jobJson?: string;
      payloadJson?: string;
      startedAt?: string;
      attempts?: number;
    };
    if (!parsed.claimed || !parsed.jobJson || !parsed.payloadJson || !parsed.buildId) {
      return { claimed: false };
    }

    const extraLogs = await client
      .lrange(`${this.prefix}:joblogs:${parsed.buildId}`, 0, -1)
      .catch(() => []);
    const job = hydrateJobRecord(
      parsed.jobJson,
      {
        lifecycleState: 'PREPARING',
        status: 'preparing',
        startedAt: parsed.startedAt || new Date(nowMs).toISOString(),
      },
      extraLogs
    );
    if (!job) {
      return { claimed: false };
    }
    const payload = JSON.parse(parsed.payloadJson) as QueuedBuildPayload;
    if (typeof parsed.attempts === 'number') {
      payload.attempts = Math.max(payload.attempts, parsed.attempts);
    }
    metricsCollector.recordQueueLatency(Math.max(0, nowMs - payload.enqueuedAtMs));

    await this.publishEvent(job.buildId, {
      type: 'status',
      lifecycleState: 'PREPARING',
      status: 'preparing',
    });

    return { claimed: true, job, payload };
  }

  async renewLease(
    buildId: string,
    workerId: string,
    leaseTtlMs: number,
    nowMs = Date.now()
  ): Promise<boolean> {
    const client = this.getOrCreateClient();
    const res = await client.eval(
      LUA_HEARTBEAT_SCRIPT,
      [`${this.prefix}:active:leases`],
      [buildId, workerId, nowMs + leaseTtlMs]
    );
    return Number(res) === 1;
  }

  async isCancelRequested(buildId: string): Promise<boolean> {
    const client = this.getOrCreateClient();
    const val = await client.get(`${this.prefix}:cancel:${buildId}`);
    if (val === '1') return true;
    const state = await client.hget(`${this.prefix}:jobmeta:${buildId}`, 'lifecycleState');
    if (state === 'CANCELLED') return true;
    if (state) return false;
    const job = await this.getJob(buildId);
    return job?.lifecycleState === 'CANCELLED';
  }

  async subscribeToCancellations(
    handler: (buildId: string) => void
  ): Promise<() => Promise<void>> {
    const sub = this.getOrCreateSubscriber();
    if (!sub) return async () => {};
    const channel = `${this.prefix}:cancel`;
    const wrapped = (_ch: string, msg: string) => {
      if (msg) handler(msg);
    };
    await sub.subscribe(channel, wrapped);
    return async () => {
      await sub.unsubscribe(channel, wrapped).catch(() => {});
    };
  }

  async getJob(buildId: string): Promise<BuildJobRecord | null> {
    const client = this.getOrCreateClient();
    const [raw, meta, extraLogs] = await Promise.all([
      client.get(`${this.prefix}:job:${buildId}`),
      client.hgetall(`${this.prefix}:jobmeta:${buildId}`),
      client.lrange(`${this.prefix}:joblogs:${buildId}`, 0, -1),
    ]);
    if (!raw) return null;
    return hydrateJobRecord(raw, meta, extraLogs);
  }

  async getUserQueuedCount(userId: string): Promise<number> {
    const client = this.getOrCreateClient();
    return client.zcard(`${this.prefix}:userqueued:${userId}`);
  }

  async saveJob(job: BuildJobRecord, ttlSec = 21600): Promise<void> {
    const client = this.getOrCreateClient();
    await Promise.all([
      client.set(`${this.prefix}:job:${job.buildId}`, JSON.stringify(job), { exSeconds: ttlSec }),
      client.hset(`${this.prefix}:jobmeta:${job.buildId}`, {
        buildId: job.buildId,
        userId: job.userId,
        projectId: job.projectId,
        architecture: job.architecture,
        lifecycleState: job.lifecycleState,
        status: job.status,
        startedAt: job.startedAt ?? '',
        completedAt: job.completedAt ?? '',
        failureCode: job.failureCode ?? '',
        failureReason: job.failureReason ?? '',
      }),
      client.expire(`${this.prefix}:jobmeta:${job.buildId}`, ttlSec),
    ]);
  }

  async updateJobStage(
    buildId: string,
    nextStage: BuildLifecycleState,
    workerId = ''
  ): Promise<BuildJobRecord | null> {
    const client = this.getOrCreateClient();
    const nextStatus = lifecycleStateToLegacyStatus(nextStage);
    const rawReply = await client.eval(
      LUA_UPDATE_STAGE_SCRIPT,
      [`${this.prefix}:jobmeta:${buildId}`, `${this.prefix}:active:leases`],
      [buildId, nextStage, nextStatus, workerId]
    );
    const parsed = JSON.parse(String(rawReply)) as {
      updated: boolean;
      lifecycleState?: BuildLifecycleState;
      status?: BuildJobRecord['status'];
    };
    if (!parsed.updated) {
      return this.getJob(buildId);
    }
    await this.publishEvent(buildId, {
      type: 'status',
      lifecycleState: nextStage,
      status: nextStatus,
    });
    return this.getJob(buildId);
  }

  async releaseLease(buildId: string, workerId?: string): Promise<void> {
    const client = this.getOrCreateClient();
    if (!workerId) {
      await client.hdel(`${this.prefix}:active:leases`, buildId);
      return;
    }
    const raw = await client.hget(`${this.prefix}:active:leases`, buildId);
    if (!raw) return;
    try {
      const lease = JSON.parse(raw) as JobLeaseRecord;
      if (lease.workerId === workerId) {
        await client.hdel(`${this.prefix}:active:leases`, buildId);
      }
    } catch {
      await client.hdel(`${this.prefix}:active:leases`, buildId);
    }
  }

  async finalizeJob(params: {
    job: BuildJobRecord;
    workerId: string;
    retryableFailure?: boolean;
  }): Promise<{ job: BuildJobRecord; retried: boolean; deadLettered: boolean; applied: boolean }> {
    const client = this.getOrCreateClient();
    const nowMs = Date.now();

    // Enforce COMPLETED artifact invariant prior to atomic commit
    if (params.job.lifecycleState === 'COMPLETED' && params.job.artifacts.length === 0) {
      params.job.lifecycleState = 'FAILED';
      params.job.status = 'failed';
      params.job.failureCode = 'ARTIFACT_VERIFICATION_REQUIRED';
      params.job.failureReason =
        'Build cannot transition to COMPLETED without persisted and SHA-256 verified artifacts.';
    }

    let retryPayloadJson = '';
    let retryLogLine = '';
    const [payloadRaw, metaAttemptsRaw, metaMaxAttemptsRaw] = await Promise.all([
      client.get(`${this.prefix}:payload:${params.job.buildId}`),
      client.hget(`${this.prefix}:jobmeta:${params.job.buildId}`, 'attempts'),
      client.hget(`${this.prefix}:jobmeta:${params.job.buildId}`, 'maxAttempts'),
    ]);
    const parsedPayload = payloadRaw ? (JSON.parse(payloadRaw) as QueuedBuildPayload) : null;
    const effectiveAttempts = Math.max(
      parsedPayload?.attempts ?? 0,
      metaAttemptsRaw !== null ? Number.parseInt(metaAttemptsRaw, 10) || 0 : 0
    );
    const effectiveMaxAttempts =
      metaMaxAttemptsRaw !== null
        ? Number.parseInt(metaMaxAttemptsRaw, 10) || 0
        : parsedPayload?.maxAttempts ?? 0;

    if (params.retryableFailure && params.job.lifecycleState === 'FAILED' && parsedPayload) {
      if (effectiveAttempts < effectiveMaxAttempts) {
        parsedPayload.attempts = effectiveAttempts + 1;
        retryPayloadJson = JSON.stringify(parsedPayload);
        retryLogLine = `[queue] Transient worker interruption; re-queued attempt ${parsedPayload.attempts + 1}/${effectiveMaxAttempts + 1}.`;
      }
    }

    let dlqJson = '';
    if (
      retryPayloadJson === '' &&
      (params.job.lifecycleState === 'FAILED' ||
        params.job.lifecycleState === 'RESOURCE_LIMIT_EXCEEDED' ||
        params.job.lifecycleState === 'TIMED_OUT')
    ) {
      const dlqFailureCodes = new Set([
        'WORKER_CRASH_RECOVERED',
        'WORKER_CRASHED',
        'INTERNAL_COMPILER_ERROR',
        'ARTIFACT_PERSISTENCE_FAILED',
        'ARTIFACT_VERIFICATION_REQUIRED',
        'BUILD_TIMEOUT',
        'RESOURCE_LIMIT_EXCEEDED',
      ]);
      if (params.job.failureCode && dlqFailureCodes.has(params.job.failureCode)) {
        dlqJson = JSON.stringify({
          buildId: params.job.buildId,
          userId: params.job.userId,
          projectId: params.job.projectId,
          architecture: params.job.architecture,
          attempts: effectiveAttempts,
          failureCode: params.job.failureCode,
          failureReason: params.job.failureReason || 'Build failed.',
          failedAt: params.job.completedAt ?? new Date(nowMs).toISOString(),
        } satisfies DeadLetterRecord);
      }
    }

    const rawReply = await client.eval(
      LUA_FINALIZE_SCRIPT,
      [
        `${this.prefix}:job:${params.job.buildId}`,
        `${this.prefix}:jobmeta:${params.job.buildId}`,
        `${this.prefix}:joblogs:${params.job.buildId}`,
        `${this.prefix}:payload:${params.job.buildId}`,
        `${this.prefix}:pending`,
        `${this.prefix}:active:leases`,
        `${this.prefix}:dlq`,
      ],
      [
        params.job.buildId,
        params.workerId,
        params.job.lifecycleState,
        params.job.status,
        JSON.stringify(params.job),
        retryPayloadJson,
        params.job.artifacts.length > 0 ? '1' : '0',
        params.retryableFailure ? '1' : '0',
        dlqJson,
        params.job.failureCode ?? '',
        params.job.failureReason ?? '',
        params.job.completedAt ?? '',
        retryLogLine,
        `${this.prefix}:userqueued:${params.job.userId}`,
        nowMs,
      ]
    );

    const parsed = JSON.parse(String(rawReply)) as {
      applied: boolean;
      outcome: string;
      deadLettered?: boolean;
    };

    if (!parsed.applied) {
      // Cancelled concurrently or lease already reclaimed by stale recovery
      const latest = (await this.getJob(params.job.buildId)) ?? params.job;
      return { job: latest, retried: false, deadLettered: false, applied: false };
    }

    if (parsed.outcome === 'retried') {
      params.job.lifecycleState = 'QUEUED';
      params.job.status = 'queued';
      params.job.failureCode = undefined;
      params.job.failureReason = undefined;
      params.job.completedAt = undefined;
      if (retryLogLine) params.job.logs.push(retryLogLine);
      await this.publishEvent(params.job.buildId, {
        type: 'status',
        lifecycleState: 'QUEUED',
        status: 'queued',
      });
      return { job: params.job, retried: true, deadLettered: false, applied: true };
    }

    metricsCollector.recordBuildTerminal({
      lifecycleState: params.job.lifecycleState,
      durationMs: params.job.durationMs,
      failureCode: params.job.failureCode,
    });

    if (params.job.artifacts.length > 0) {
      await this.publishEvent(params.job.buildId, {
        type: 'artifact',
        artifacts: params.job.artifacts,
      });
    }
    await this.publishEvent(params.job.buildId, {
      type: 'status',
      lifecycleState: params.job.lifecycleState,
      status: params.job.status,
    });
    await this.publishEvent(params.job.buildId, {
      type: 'done',
      lifecycleState: params.job.lifecycleState,
      status: params.job.status,
      build: { ...params.job },
    });

    return {
      job: params.job,
      retried: false,
      deadLettered: Boolean(parsed.deadLettered),
      applied: true,
    };
  }

  async pushDeadLetter(record: DeadLetterRecord): Promise<void> {
    const client = this.getOrCreateClient();
    const dlqKey = `${this.prefix}:dlq`;
    await client.lpush(dlqKey, JSON.stringify(record));
    await client.ltrim(dlqKey, 0, 199);
  }

  async listDeadLetters(limit = 50): Promise<DeadLetterRecord[]> {
    const client = this.getOrCreateClient();
    const rows = await client.lrange(`${this.prefix}:dlq`, 0, Math.max(0, limit - 1));
    const out: DeadLetterRecord[] = [];
    for (const row of rows) {
      try {
        out.push(JSON.parse(row) as DeadLetterRecord);
      } catch {
        // Ignore malformed entry
      }
    }
    return out;
  }

  async cancelJob(
    buildId: string,
    userId: string,
    nowMs = Date.now()
  ): Promise<
    | { ok: true; job: BuildJobRecord; alreadyTerminal: boolean }
    | { ok: false; status: number; error: string }
  > {
    const client = this.getOrCreateClient();
    const rawReply = await client.eval(
      LUA_CANCEL_SCRIPT,
      [
        `${this.prefix}:job:${buildId}`,
        `${this.prefix}:jobmeta:${buildId}`,
        `${this.prefix}:joblogs:${buildId}`,
        `${this.prefix}:pending`,
        `${this.prefix}:active:leases`,
        `${this.prefix}:cancel:${buildId}`,
      ],
      [buildId, userId, new Date(nowMs).toISOString(), this.prefix]
    );

    const parsed = JSON.parse(String(rawReply)) as {
      ok: boolean;
      status?: number;
      error?: string;
      alreadyTerminal?: boolean;
    };

    if (!parsed.ok) {
      return {
        ok: false,
        status: parsed.status ?? 500,
        error: parsed.error ?? 'Failed to cancel build job.',
      };
    }

    const job = await this.getJob(buildId);
    if (!job) {
      return { ok: false, status: 404, error: 'Build job not found.' };
    }

    if (!parsed.alreadyTerminal) {
      await client.publish(`${this.prefix}:cancel`, buildId);
      await this.publishEvent(buildId, {
        type: 'log',
        stream: 'system',
        line: '[queue] Build cancelled by user.',
      });
      await this.publishEvent(buildId, {
        type: 'status',
        lifecycleState: 'CANCELLED',
        status: 'cancelled',
      });
      await this.publishEvent(buildId, {
        type: 'done',
        lifecycleState: 'CANCELLED',
        status: 'cancelled',
        build: { ...job },
      });
      metricsCollector.recordBuildTerminal({
        lifecycleState: 'CANCELLED',
        failureCode: 'BUILD_CANCELLED',
      });
    }

    return { ok: true, job, alreadyTerminal: Boolean(parsed.alreadyTerminal) };
  }

  async reconcileStaleJobs(
    nowMs = Date.now(),
    staleJobTimeoutMs = 120_000
  ): Promise<{ recovered: number; retried: number; deadLettered: number }> {
    const client = this.getOrCreateClient();
    const nowIso = new Date(nowMs).toISOString();
    const rawReply = await client.eval(
      LUA_RECONCILE_SCRIPT,
      [`${this.prefix}:active:leases`, `${this.prefix}:pending`, `${this.prefix}:dlq`],
      [this.prefix, nowMs, staleJobTimeoutMs, nowIso]
    );

    let actions: Array<{
      buildId: string;
      workerId?: string;
      retried: boolean;
      nextAttempts?: number;
      logMsg: string;
    }> = [];
    try {
      const parsed = JSON.parse(String(rawReply));
      if (Array.isArray(parsed)) actions = parsed;
    } catch {
      actions = [];
    }

    let recovered = 0;
    let retried = 0;
    let deadLettered = 0;

    for (const act of actions) {
      recovered += 1;
      if (act.retried) {
        retried += 1;
        // Update payload attempts counter in Node.js JSON without Lua cjson re-encoding payload arrays
        const payloadRaw = await client.get(`${this.prefix}:payload:${act.buildId}`);
        if (payloadRaw && typeof act.nextAttempts === 'number') {
          try {
            const payload = JSON.parse(payloadRaw) as QueuedBuildPayload;
            payload.attempts = act.nextAttempts;
            await client.set(`${this.prefix}:payload:${act.buildId}`, JSON.stringify(payload), {
              exSeconds: 21600,
            });
          } catch {
            // Ignore malformed payload
          }
        }
        await this.publishEvent(act.buildId, {
          type: 'log',
          stream: 'system',
          line: act.logMsg,
        });
        await this.publishEvent(act.buildId, {
          type: 'status',
          lifecycleState: 'QUEUED',
          status: 'queued',
        });
        metricsCollector.recordWorkerCrashRecovered(true, false);
      } else {
        deadLettered += 1;
        const job = await this.getJob(act.buildId);
        await this.publishEvent(act.buildId, {
          type: 'status',
          lifecycleState: 'FAILED',
          status: 'failed',
        });
        await this.publishEvent(act.buildId, {
          type: 'done',
          lifecycleState: 'FAILED',
          status: 'failed',
          ...(job ? { build: job } : {}),
        });
        metricsCollector.recordWorkerCrashRecovered(false, true);
        metricsCollector.recordBuildTerminal({
          lifecycleState: 'FAILED',
          failureCode: 'WORKER_CRASH_RECOVERED',
        });
      }

      logStructured('warn', 'queue.stale_job_recovered', 'Recovered orphaned worker build lease', {
        buildId: act.buildId,
        workerId: act.workerId,
        retried: act.retried,
      });
    }

    return { recovered, retried, deadLettered };
  }

  async listUserBuilds(
    userId: string,
    projectId?: string,
    limit = 25
  ): Promise<BuildJobRecord[]> {
    const client = this.getOrCreateClient();
    const ids = await client.zrangebyscore(`${this.prefix}:user:${userId}:builds`, '-inf', '+inf');
    const orderedIds = ids.reverse().slice(0, Math.max(1, limit * 2));
    const records: BuildJobRecord[] = [];
    for (const id of orderedIds) {
      const job = await this.getJob(id);
      if (!job) continue;
      if (projectId && job.projectId !== projectId) continue;
      records.push(job);
      if (records.length >= limit) break;
    }
    return records;
  }

  async publishEvent(
    buildId: string,
    payload: Omit<BuildStreamEvent, 'seq' | 'buildId' | 'timestamp'>
  ): Promise<BuildStreamEvent> {
    const client = this.getOrCreateClient();
    const encoded = await client.eval(
      LUA_PUBLISH_EVENT_SCRIPT,
      [`${this.prefix}:seq:${buildId}`, `${this.prefix}:events:${buildId}`],
      [buildId, new Date().toISOString(), JSON.stringify(payload), 500, 21600]
    );
    const jsonStr = String(encoded);
    await client.publish(`${this.prefix}:pubsub:${buildId}`, jsonStr);
    return JSON.parse(jsonStr) as BuildStreamEvent;
  }

  async getEventsAfter(buildId: string, afterSeq = 0): Promise<BuildStreamEvent[]> {
    const client = this.getOrCreateClient();
    const min = afterSeq > 0 ? `(${afterSeq}` : '-inf';
    const rawItems = await client.zrangebyscore(`${this.prefix}:events:${buildId}`, min, '+inf');
    const out: BuildStreamEvent[] = [];
    for (const raw of rawItems) {
      try {
        out.push(JSON.parse(raw) as BuildStreamEvent);
      } catch {
        // Ignore malformed frame
      }
    }
    return out;
  }

  async subscribeToBuildEvents(
    buildId: string,
    handler: (event: BuildStreamEvent) => void
  ): Promise<() => Promise<void>> {
    const sub = this.getOrCreateSubscriber();
    if (!sub) return async () => {};
    const channel = `${this.prefix}:pubsub:${buildId}`;
    const onMsg = (_ch: string, msg: string) => {
      try {
        const parsed = JSON.parse(msg) as BuildStreamEvent;
        handler(parsed);
      } catch {
        // Ignore malformed message
      }
    };
    await sub.subscribe(channel, onMsg);
    return async () => {
      await sub.unsubscribe(channel, onMsg).catch(() => {});
    };
  }

  async getMetricsSnapshot(): Promise<RedisQueueMetrics> {
    const client = this.getOrCreateClient();
    const start = Date.now();
    await client.ping();
    const redisLatencyMs = Date.now() - start;

    const [queuedTotal, dlqTotal, rawLeases] = await Promise.all([
      client.llen(`${this.prefix}:pending`),
      client.llen(`${this.prefix}:dlq`),
      client.hgetall(`${this.prefix}:active:leases`),
    ]);

    const activeByArchitecture: Record<string, number> = {};
    const activeUserCounts: Record<string, number> = {};
    let activeTotal = 0;

    for (const raw of Object.values(rawLeases)) {
      try {
        const lease = JSON.parse(raw) as JobLeaseRecord;
        activeTotal += 1;
        activeByArchitecture[lease.architecture] =
          (activeByArchitecture[lease.architecture] ?? 0) + 1;
        activeUserCounts[lease.userId] = (activeUserCounts[lease.userId] ?? 0) + 1;
      } catch {
        // Ignore malformed lease
      }
    }

    return {
      activeTotal,
      queuedTotal,
      dlqTotal,
      activeByArchitecture,
      activeUserCounts,
      redisLatencyMs,
    };
  }

  async registerWorkerHeartbeat(
    info: Omit<WorkerHeartbeatInfo, 'lastHeartbeatAt' | 'expiresAtMs'>,
    ttlMs = 45_000,
    nowMs = Date.now()
  ): Promise<void> {
    const client = this.getOrCreateClient();
    const record: WorkerHeartbeatInfo = {
      ...info,
      lastHeartbeatAt: new Date(nowMs).toISOString(),
      expiresAtMs: nowMs + ttlMs,
    };
    await client.hset(`${this.prefix}:workers`, {
      [info.workerId]: JSON.stringify(record),
    });
  }

  async unregisterWorker(workerId: string): Promise<void> {
    const client = this.getOrCreateClient();
    await client.hdel(`${this.prefix}:workers`, workerId);
  }

  async listActiveWorkers(nowMs = Date.now()): Promise<WorkerHeartbeatInfo[]> {
    const client = this.getOrCreateClient();
    const raw = await client.hgetall(`${this.prefix}:workers`);
    const active: WorkerHeartbeatInfo[] = [];
    const expiredIds: string[] = [];

    for (const [id, jsonStr] of Object.entries(raw)) {
      try {
        const parsed = JSON.parse(jsonStr) as WorkerHeartbeatInfo;
        if (parsed.expiresAtMs >= nowMs) {
          active.push(parsed);
        } else {
          expiredIds.push(id);
        }
      } catch {
        expiredIds.push(id);
      }
    }

    if (expiredIds.length > 0) {
      await client.hdel(`${this.prefix}:workers`, ...expiredIds).catch(() => {});
    }
    return active;
  }
}

declare global {
  var __ORIV_REDIS_QUEUE_ENGINE__: RedisDistributedQueueEngine | undefined;
}

export function getSharedRedisQueueEngine(
  env: Record<string, string | undefined> = process.env
): RedisDistributedQueueEngine {
  if (!globalThis.__ORIV_REDIS_QUEUE_ENGINE__) {
    globalThis.__ORIV_REDIS_QUEUE_ENGINE__ = new RedisDistributedQueueEngine(env);
  }
  return globalThis.__ORIV_REDIS_QUEUE_ENGINE__;
}

export function resetSharedRedisQueueEngineForTesting(): void {
  if (process.env.NODE_ENV !== 'test' && process.env.ORIV_ALLOW_TEST_PROVIDERS !== '1') {
    throw new Error('resetSharedRedisQueueEngineForTesting is restricted to tests.');
  }
  if (globalThis.__ORIV_REDIS_QUEUE_ENGINE__) {
    void globalThis.__ORIV_REDIS_QUEUE_ENGINE__.close();
    globalThis.__ORIV_REDIS_QUEUE_ENGINE__ = undefined;
  }
}

export function createRedisFingerprint(input: CreateBuildRequestInput): string {
  const hash = crypto.createHash('sha256');
  hash.update(input.projectId);
  hash.update('|');
  hash.update(input.board);
  hash.update('|');
  hash.update(input.processorId ?? '');
  hash.update('|');
  hash.update(input.optimization);
  hash.update('|');
  hash.update((input.buildFlags ?? []).join(','));
  for (const f of [...input.files].sort((a, b) => a.path.localeCompare(b.path))) {
    hash.update(`|${f.path}:${f.content}`);
  }
  return hash.digest('hex').slice(0, 24);
}
