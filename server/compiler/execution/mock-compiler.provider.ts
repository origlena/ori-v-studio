import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { CompilerIsolationCapabilities } from '@/features/compiler/types/compiler.types';
import type {
  CompilerIsolationProvider,
  CompilerWorkerExecutionRequest,
  CompilerWorkerExecutionResult,
} from './isolation-provider';

export type MockCompileHandler = (
  request: CompilerWorkerExecutionRequest,
  outputDir: string
) => Promise<Omit<CompilerWorkerExecutionResult, 'isolationProvider' | 'cleanup'>>;

/**
 * Strictly test-only CompilerIsolationProvider for deterministic unit/lifecycle/SSE/artifact tests.
 * Refuses instantiation outside `NODE_ENV === 'test'` or `ORIV_ALLOW_TEST_PROVIDERS === '1'`.
 */
export class MockCompilerIsolationProvider implements CompilerIsolationProvider {
  readonly providerId = 'mock-compiler-isolation-test-only';

  private readonly handler: MockCompileHandler;

  constructor(handler: MockCompileHandler) {
    if (
      process.env.NODE_ENV !== 'test' &&
      process.env.ORIV_ALLOW_TEST_PROVIDERS !== '1'
    ) {
      throw new Error(
        'MockCompilerIsolationProvider is strictly restricted to automated test environments.'
      );
    }
    this.handler = handler;
  }

  async probeCapabilities(): Promise<CompilerIsolationCapabilities> {
    return {
      available: true,
      providerId: this.providerId,
      mode: 'mock',
      runtimeBinary: 'mock-test-harness',
      verifiedIsolation: true,
      networkIsolated: true,
      filesystemIsolated: true,
      resourceLimitsEnforced: true,
      reason: 'Test-only mock compiler isolation provider.',
    };
  }

  async execute(
    request: CompilerWorkerExecutionRequest
  ): Promise<CompilerWorkerExecutionResult> {
    const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oriv-mock-out-'));
    const cleanup = async () => {
      await fs.rm(outputDir, { recursive: true, force: true }).catch(() => {});
    };
    const res = await this.handler(request, outputDir);
    return {
      ...res,
      outputDir: res.outputDir ?? outputDir,
      isolationProvider: this.providerId,
      cleanup,
    };
  }
}
