import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TERMINAL_EXECUTION_STATUSES,
  TERMINAL_FINAL_STATUSES,
  TERMINAL_LIMITS,
} from '@/server/terminal/types';
import {
  cancelTerminalExecutionSchema,
  createTerminalExecutionSchema,
  listTerminalHistoryQuerySchema,
  streamAfterSeqQuerySchema,
  terminalExecutionIdSchema,
  terminalWorkdirSchema,
} from '@/server/terminal/validation';

test('Step 2 — Terminal lifecycle states and conservative governance defaults match specification', () => {
  assert.deepEqual(TERMINAL_EXECUTION_STATUSES, [
    'QUEUED',
    'STARTING',
    'RUNNING',
    'COMPLETED',
    'FAILED',
    'CANCELLED',
    'TIMED_OUT',
    'RESOURCE_LIMIT_EXCEEDED',
  ]);
  assert.equal(TERMINAL_FINAL_STATUSES.has('QUEUED'), false);
  assert.equal(TERMINAL_FINAL_STATUSES.has('RUNNING'), false);
  assert.equal(TERMINAL_FINAL_STATUSES.has('COMPLETED'), true);
  assert.equal(TERMINAL_FINAL_STATUSES.has('RESOURCE_LIMIT_EXCEEDED'), true);

  assert.equal(TERMINAL_LIMITS.MAX_EXECUTION_DURATION_MS, 60_000);
  assert.equal(TERMINAL_LIMITS.MAX_CONCURRENT_EXECUTIONS_PER_USER, 2);
  assert.equal(TERMINAL_LIMITS.MAX_OUTPUT_BYTES, 1024 * 1024);
  assert.equal(TERMINAL_LIMITS.MAX_QUEUED_EXECUTIONS_PER_USER, 5);
});

test('Step 2 — Zod validation accepts valid structured/commandLine requests and rejects shell/traversal abuse', () => {
  const validStructured = createTerminalExecutionSchema.safeParse({
    projectId: 'proj_1234abcd',
    commandId: 'workspace.ls',
    args: ['-la', 'src'],
    cwd: 'src',
    timeoutMs: 15_000,
  });
  assert.equal(validStructured.success, true);

  const validCommandLine = createTerminalExecutionSchema.safeParse({
    projectId: 'proj_1234abcd',
    commandLine: 'node --check src/index.js',
    cwd: '.',
  });
  assert.equal(validCommandLine.success, true);

  // Reject missing both commandId and commandLine
  assert.equal(
    createTerminalExecutionSchema.safeParse({ projectId: 'proj_1234abcd' }).success,
    false
  );

  // Reject combining commandId and commandLine
  assert.equal(
    createTerminalExecutionSchema.safeParse({
      projectId: 'proj_1234abcd',
      commandId: 'workspace.pwd',
      commandLine: 'pwd',
    }).success,
    false
  );

  // Reject extra unknown properties (.strict())
  assert.equal(
    createTerminalExecutionSchema.safeParse({
      projectId: 'proj_1234abcd',
      commandId: 'workspace.pwd',
      env: { [['FIREBASE_ADMIN', 'PRIVATE_KEY'].join('_')]: 'leak' },
    }).success,
    false
  );

  // Reject timeout above 60s limit
  assert.equal(
    createTerminalExecutionSchema.safeParse({
      projectId: 'proj_1234abcd',
      commandId: 'workspace.pwd',
      timeoutMs: 60_001,
    }).success,
    false
  );

  // Reject shell metacharacters in args
  assert.equal(
    createTerminalExecutionSchema.safeParse({
      projectId: 'proj_1234abcd',
      commandId: 'workspace.cat',
      args: ['main.cpp; rm -rf /'],
    }).success,
    false
  );

  // Reject path traversal and absolute cwd
  assert.equal(terminalWorkdirSchema.safeParse('../etc').success, false);
  assert.equal(terminalWorkdirSchema.safeParse('/etc/passwd').success, false);
  assert.equal(terminalWorkdirSchema.safeParse('~/secrets').success, false);
  assert.equal(terminalWorkdirSchema.safeParse('src/lib').success, true);

  // Validate execution ID, cancel body, history query, and stream query
  assert.equal(terminalExecutionIdSchema.safeParse('exec_0123456789abcdef').success, true);
  assert.equal(terminalExecutionIdSchema.safeParse('../bad').success, false);
  assert.equal(cancelTerminalExecutionSchema.safeParse({ reason: 'User aborted' }).success, true);
  assert.equal(
    listTerminalHistoryQuerySchema.safeParse({ projectId: 'proj_1234', limit: 20 }).success,
    true
  );
  assert.equal(streamAfterSeqQuerySchema.safeParse({ afterSeq: 12 }).success, true);
});
