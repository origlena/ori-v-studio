import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  ArtifactManifestResponse,
  BuildJobRecord,
  FirmwareArtifactExtension,
  FirmwareArtifactMetadata,
} from '@/features/compiler/types/compiler.types';
import { metricsCollector } from '@/server/observability/metrics';
import {
  CloudObjectArtifactStorage,
  LocalTempArtifactStorage,
  resolveArtifactStorageAdapter,
  type ArtifactStorageAdapter,
} from './storage-adapter';

export const ARTIFACT_ROOT_DIR = path.join(os.tmpdir(), 'oriv-artifacts');
export const MAX_ARTIFACT_BYTES = 16 * 1024 * 1024; // 16 MB single artifact cap (supports ESP32 ELF)
export const MAX_BUILD_TOTAL_ARTIFACT_BYTES = 32 * 1024 * 1024; // 32 MB per build cap
export const ARTIFACT_RETENTION_MS = 6 * 60 * 60 * 1000; // 6 hours

let testArtifactStorageOverride: ArtifactStorageAdapter | null = null;

export function setArtifactStorageAdapterForTesting(
  adapter: ArtifactStorageAdapter | null
): void {
  if (
    adapter !== null &&
    process.env.NODE_ENV !== 'test' &&
    process.env.ORIV_ALLOW_TEST_PROVIDERS !== '1'
  ) {
    throw new Error('Artifact storage adapter overrides are restricted to test environments.');
  }
  testArtifactStorageOverride = adapter;
}

export function getActiveArtifactStorageAdapter(): ArtifactStorageAdapter {
  if (testArtifactStorageOverride) return testArtifactStorageOverride;
  if (process.env.ORIV_ARTIFACT_STORAGE_MODE?.trim().toLowerCase() === 'cloud') {
    return resolveArtifactStorageAdapter(process.env);
  }
  return new LocalTempArtifactStorage(ARTIFACT_ROOT_DIR);
}

const SAFE_BUILD_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;
const SAFE_ARTIFACT_NAME_RE = /^[a-zA-Z0-9._-]{1,96}\.(?:hex|elf|bin|map|json)$/;

const CONTENT_TYPE_BY_EXT: Record<FirmwareArtifactExtension, string> = {
  '.hex': 'text/plain; charset=utf-8',
  '.elf': 'application/octet-stream',
  '.bin': 'application/octet-stream',
  '.map': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

/**
 * Validates Intel HEX format:
 * - Every non-empty line starts with ':' and has valid hex bytes
 * - Per-record two's complement checksum matches
 * - Contains mandatory EOF record `:00000001FF`
 */
export function validateIntelHexBuffer(buf: Buffer): { valid: boolean; reason?: string } {
  if (buf.length < 11) {
    return { valid: false, reason: 'Intel HEX file is empty or truncated.' };
  }
  const text = buf.toString('utf8');
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (lines.length === 0) {
    return { valid: false, reason: 'Intel HEX contains no records.' };
  }

  let sawEof = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.startsWith(':') || line.length < 11 || (line.length - 1) % 2 !== 0) {
      return { valid: false, reason: `Malformed Intel HEX record at line ${i + 1}.` };
    }
    const hexBody = line.slice(1);
    if (!/^[0-9a-fA-F]+$/.test(hexBody)) {
      return { valid: false, reason: `Non-hexadecimal characters in Intel HEX at line ${i + 1}.` };
    }

    const byteCount = Number.parseInt(hexBody.slice(0, 2), 16);
    const expectedHexLen = (byteCount + 5) * 2;
    if (hexBody.length !== expectedHexLen) {
      return { valid: false, reason: `Intel HEX length mismatch at line ${i + 1}.` };
    }

    let sum = 0;
    for (let pos = 0; pos < hexBody.length; pos += 2) {
      sum = (sum + Number.parseInt(hexBody.slice(pos, pos + 2), 16)) & 0xff;
    }
    if (sum !== 0) {
      return { valid: false, reason: `Intel HEX checksum failed at line ${i + 1}.` };
    }

    const recordType = hexBody.slice(6, 8);
    if (recordType === '01' && line.toUpperCase() === ':00000001FF') {
      sawEof = true;
    }
  }

  if (!sawEof) {
    return { valid: false, reason: 'Intel HEX is missing mandatory EOF record (:00000001FF).' };
  }
  return { valid: true };
}

/**
 * Validates ELF binary magic header (0x7F 'E' 'L' 'F').
 */
export function validateElfBuffer(buf: Buffer): { valid: boolean; reason?: string } {
  if (buf.length < 52) {
    return { valid: false, reason: 'ELF binary is too small to contain an ELF header.' };
  }
  if (buf[0] !== 0x7f || buf[1] !== 0x45 || buf[2] !== 0x4c || buf[3] !== 0x46) {
    return { valid: false, reason: 'ELF binary failed 0x7F ELF magic byte verification.' };
  }
  return { valid: true };
}

/**
 * Validates ESP32 partition table binary (`partitions.bin`, starts with 0xAA 0x50 entry magic).
 */
export function validateEsp32PartitionsBuffer(buf: Buffer): { valid: boolean; reason?: string } {
  if (buf.length < 32 || buf.length > 64 * 1024) {
    return { valid: false, reason: 'ESP32 partition table binary size is out of bounds.' };
  }
  if (buf[0] !== 0xaa || buf[1] !== 0x50) {
    return { valid: false, reason: 'ESP32 partitions.bin failed 0xAA 0x50 partition table magic check.' };
  }
  return { valid: true };
}

/**
 * Validates ESP32 application image header (magic byte 0xE9).
 */
export function validateEsp32BinBuffer(buf: Buffer): { valid: boolean; reason?: string } {
  if (buf.length < 256) {
    return { valid: false, reason: 'ESP32 firmware binary is unexpectedly small (< 256 bytes).' };
  }
  if (buf[0] !== 0xe9) {
    return { valid: false, reason: 'ESP32 .bin image failed 0xE9 Espressif header verification.' };
  }
  return { valid: true };
}

/**
 * Validates GNU ld linker map output (.map).
 */
export function validateLinkerMapBuffer(buf: Buffer): { valid: boolean; reason?: string } {
  if (buf.length < 32) {
    return { valid: false, reason: 'Linker map file is empty or truncated.' };
  }
  const preview = buf.subarray(0, 4096).toString('utf8');
  if (
    !/(Memory Configuration|Linker script and memory map|Archive member|\.(?:text|data|bss))/i.test(
      preview
    )
  ) {
    return { valid: false, reason: 'Linker map file lacks expected GNU ld section headers.' };
  }
  return { valid: true };
}

/**
 * Validates JSON build report artifact.
 */
export function validateBuildReportJsonBuffer(buf: Buffer): { valid: boolean; reason?: string } {
  if (buf.length < 2 || buf.length > 512 * 1024) {
    return { valid: false, reason: 'JSON build report size is out of bounds.' };
  }
  try {
    const parsed = JSON.parse(buf.toString('utf8')) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || typeof parsed.buildId !== 'string') {
      return { valid: false, reason: 'JSON build report is missing required buildId field.' };
    }
    return { valid: true };
  } catch {
    return { valid: false, reason: 'JSON build report failed JSON syntax verification.' };
  }
}

export function validateArtifactBuffer(
  extension: FirmwareArtifactExtension,
  buf: Buffer
): { valid: boolean; reason?: string } {
  switch (extension) {
    case '.hex':
      return validateIntelHexBuffer(buf);
    case '.elf':
      return validateElfBuffer(buf);
    case '.bin':
      return validateEsp32BinBuffer(buf);
    case '.map':
      return validateLinkerMapBuffer(buf);
    case '.json':
      return validateBuildReportJsonBuffer(buf);
  }
}

export function computeSha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * Copies, validates (format + symlink rejection + size caps), and checksums compiled
 * firmware artifacts from a worker output directory into `/tmp/oriv-artifacts/<buildId>/`.
 */
export async function storeBuildArtifacts(params: {
  buildId: string;
  sourceOutputDir: string;
  candidateFiles: string[];
  primaryExtension: '.hex' | '.bin';
  allowedExtensions: readonly FirmwareArtifactExtension[];
  storageAdapter?: ArtifactStorageAdapter;
}): Promise<{
  artifacts: FirmwareArtifactMetadata[];
  validationErrors: string[];
}> {
  if (!SAFE_BUILD_ID_RE.test(params.buildId)) {
    throw new Error('Invalid buildId for artifact storage.');
  }

  const storage = params.storageAdapter ?? getActiveArtifactStorageAdapter();
  const readiness = await storage.probeReadiness();
  if (!readiness.ok) {
    return {
      artifacts: [],
      validationErrors: [readiness.reason],
    };
  }

  const resolvedSourceRoot = path.resolve(params.sourceOutputDir);
  const artifacts: FirmwareArtifactMetadata[] = [];
  const validationErrors: string[] = [];
  const expiresAt = new Date(Date.now() + ARTIFACT_RETENTION_MS).toISOString();
  let totalStoredBytes = 0;

  try {
    for (const relName of params.candidateFiles) {
      const baseName = path.basename(relName);
      if (baseName !== relName || !SAFE_ARTIFACT_NAME_RE.test(baseName)) {
        continue;
      }

      const ext = path.extname(baseName).toLowerCase() as FirmwareArtifactExtension;
      if (!params.allowedExtensions.includes(ext)) continue;

      const isBootloader = ext === '.bin' && baseName.includes('.bootloader.');
      const isPartitions = ext === '.bin' && baseName.includes('.partitions.');
      const isMerged = ext === '.bin' && baseName.includes('.merged.');

      const srcPath = path.resolve(resolvedSourceRoot, baseName);
      if (!srcPath.startsWith(resolvedSourceRoot + path.sep)) {
        validationErrors.push(`Rejected artifact path outside worker output dir: ${baseName}`);
        continue;
      }

      let lstat;
      try {
        lstat = await fs.lstat(srcPath);
      } catch {
        continue;
      }

      // Strict symlink escape rejection
      if (lstat.isSymbolicLink() || !lstat.isFile()) {
        validationErrors.push(`Rejected non-regular or symlink artifact file: ${baseName}`);
        continue;
      }

      if (lstat.size === 0 || lstat.size > MAX_ARTIFACT_BYTES) {
        validationErrors.push(
          `Artifact ${baseName} size (${lstat.size} bytes) is outside allowed bounds (1 B - 16 MB).`
        );
        continue;
      }

      if (totalStoredBytes + lstat.size > MAX_BUILD_TOTAL_ARTIFACT_BYTES) {
        validationErrors.push(
          `Total artifacts for build ${params.buildId} exceed the 32 MB storage cap.`
        );
        continue;
      }

      const buffer = await fs.readFile(srcPath);
      const check = isPartitions
        ? validateEsp32PartitionsBuffer(buffer)
        : validateArtifactBuffer(ext, buffer);
      if (!check.valid) {
        validationErrors.push(`${baseName}: ${check.reason}`);
        continue;
      }

      const normalizedFileName = isBootloader
        ? 'bootloader.bin'
        : isPartitions
        ? 'partitions.bin'
        : isMerged
        ? 'merged.bin'
        : ext === '.hex'
        ? 'firmware.hex'
        : ext === '.bin'
        ? 'firmware.bin'
        : ext === '.elf'
        ? 'firmware.elf'
        : ext === '.map'
        ? 'firmware.map'
        : 'build-report.json';

      if (artifacts.some((a) => a.fileName === normalizedFileName)) {
        continue;
      }

      const sha256 = computeSha256Hex(buffer);
      const contentType = CONTENT_TYPE_BY_EXT[ext];

      await storage.writeObject(params.buildId, normalizedFileName, buffer, {
        contentType,
        sha256,
        expiresAt,
      });

      totalStoredBytes += buffer.length;
      const isPrimary =
        ext === params.primaryExtension && !isBootloader && !isPartitions && !isMerged;
      artifacts.push({
        fileName: normalizedFileName,
        extension: ext,
        sizeBytes: buffer.length,
        sha256,
        contentType,
        isPrimary,
        validated: true,
        expiresAt,
      });
    }
  } catch (err) {
    // Interrupted-upload recovery: roll back partial objects so incomplete build artifacts are never orphaned
    await storage.deleteBuildObjects(params.buildId).catch(() => {});
    return {
      artifacts: [],
      validationErrors: [
        err instanceof Error
          ? `Artifact upload failed and was rolled back: ${err.message}`
          : 'Artifact upload failed and was rolled back.',
      ],
    };
  }

  return { artifacts, validationErrors };
}

/**
 * Generates and stores a verified JSON build report artifact (`build-report.json`)
 * alongside compiled firmware binaries.
 */
export async function storeBuildReportArtifact(
  buildId: string,
  report: Record<string, unknown>,
  storageAdapter?: ArtifactStorageAdapter
): Promise<FirmwareArtifactMetadata> {
  if (!SAFE_BUILD_ID_RE.test(buildId)) {
    throw new Error('Invalid buildId for artifact storage.');
  }

  const fileName = 'build-report.json';
  const payload = JSON.stringify(report, null, 2);
  const buffer = Buffer.from(payload, 'utf8');
  const check = validateBuildReportJsonBuffer(buffer);
  if (!check.valid) {
    throw new Error(check.reason || 'Invalid build report JSON.');
  }

  const storage = storageAdapter ?? getActiveArtifactStorageAdapter();
  const sha256 = computeSha256Hex(buffer);
  const expiresAt = new Date(Date.now() + ARTIFACT_RETENTION_MS).toISOString();

  await storage.writeObject(buildId, fileName, buffer, {
    contentType: CONTENT_TYPE_BY_EXT['.json'],
    sha256,
    expiresAt,
  });

  return {
    fileName,
    extension: '.json',
    sizeBytes: buffer.length,
    sha256,
    contentType: CONTENT_TYPE_BY_EXT['.json'],
    isPrimary: false,
    validated: true,
    expiresAt,
  };
}

export type ReadArtifactResult =
  | {
      ok: true;
      buffer: Buffer;
      fileName: string;
      contentType: string;
      sizeBytes: number;
      sha256: string;
    }
  | {
      ok: false;
      code: 'INVALID_REQUEST' | 'NOT_FOUND' | 'INTEGRITY_MISMATCH' | 'SYMLINK_REJECTED';
      error: string;
    };

/**
 * Reads a stored firmware artifact with strict path confinement, symlink rejection,
 * and mandatory SHA-256 integrity re-verification against the build manifest when provided.
 */
export async function readVerifiedBuildArtifact(
  buildId: string,
  fileName: string,
  expectedSha256?: string,
  storageAdapter?: ArtifactStorageAdapter
): Promise<ReadArtifactResult> {
  if (!SAFE_BUILD_ID_RE.test(buildId) || !SAFE_ARTIFACT_NAME_RE.test(fileName)) {
    return {
      ok: false,
      code: 'INVALID_REQUEST',
      error: 'Invalid buildId or artifact file name.',
    };
  }

  const storage = storageAdapter ?? getActiveArtifactStorageAdapter();

  try {
    const buffer = await storage.readObject(buildId, fileName);
    if (buffer.length === 0 || buffer.length > MAX_ARTIFACT_BYTES) {
      return {
        ok: false,
        code: 'NOT_FOUND',
        error: 'Artifact file size is out of allowed bounds.',
      };
    }

    const actualSha256 = computeSha256Hex(buffer);
    if (expectedSha256 && actualSha256 !== expectedSha256) {
      metricsCollector.recordArtifactDownload(buffer.length, false);
      return {
        ok: false,
        code: 'INTEGRITY_MISMATCH',
        error: 'Firmware artifact failed SHA-256 integrity verification during download.',
      };
    }

    metricsCollector.recordArtifactDownload(buffer.length, true);
    const ext = path.extname(fileName).toLowerCase() as FirmwareArtifactExtension;
    return {
      ok: true,
      buffer,
      fileName,
      contentType: CONTENT_TYPE_BY_EXT[ext] ?? 'application/octet-stream',
      sizeBytes: buffer.length,
      sha256: actualSha256,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    if (msg.includes('SYMLINK_REJECTED')) {
      return {
        ok: false,
        code: 'SYMLINK_REJECTED',
        error: 'Artifact rejected because storage entry is not a regular file.',
      };
    }
    if (msg.includes('INTEGRITY_MISMATCH')) {
      return {
        ok: false,
        code: 'INTEGRITY_MISMATCH',
        error: 'Firmware artifact failed SHA-256 integrity verification during download.',
      };
    }
    return {
      ok: false,
      code: 'NOT_FOUND',
      error: 'Artifact has expired or is no longer present in build storage.',
    };
  }
}

export async function getVerifiedArtifactSignedUrl(params: {
  buildId: string;
  fileName: string;
  expectedSha256?: string;
  expiresInSeconds?: number;
  storageAdapter?: ArtifactStorageAdapter;
}): Promise<
  | { ok: true; url: string; expiresInSeconds: number; contentType: string }
  | { ok: false; code: 'INVALID_REQUEST' | 'UNSUPPORTED' | 'NOT_FOUND' | 'INTEGRITY_MISMATCH'; error: string }
> {
  if (!SAFE_BUILD_ID_RE.test(params.buildId) || !SAFE_ARTIFACT_NAME_RE.test(params.fileName)) {
    return { ok: false, code: 'INVALID_REQUEST', error: 'Invalid buildId or artifact file name.' };
  }

  const storage = params.storageAdapter ?? getActiveArtifactStorageAdapter();
  if (storage.storageMode !== 'cloud-object' || !storage.getSignedDownloadUrl) {
    return {
      ok: false,
      code: 'UNSUPPORTED',
      error: 'Signed download URLs are only available when ORIV_ARTIFACT_STORAGE_MODE=cloud.',
    };
  }

  if (storage.getObjectMetadata) {
    const meta = await storage.getObjectMetadata(params.buildId, params.fileName);
    if (!meta) {
      return {
        ok: false,
        code: 'NOT_FOUND',
        error: 'Artifact object does not exist in cloud storage.',
      };
    }
    if (params.expectedSha256 && meta.sha256 && meta.sha256 !== params.expectedSha256) {
      metricsCollector.recordArtifactDownload(meta.sizeBytes, false);
      return {
        ok: false,
        code: 'INTEGRITY_MISMATCH',
        error: 'Cloud artifact SHA-256 metadata does not match build manifest.',
      };
    }
  }

  const ext = path.extname(params.fileName).toLowerCase() as FirmwareArtifactExtension;
  const contentType = CONTENT_TYPE_BY_EXT[ext] ?? 'application/octet-stream';
  const ttlSec = Math.min(300, Math.max(30, Math.round(params.expiresInSeconds ?? 120)));

  const url =
    storage instanceof CloudObjectArtifactStorage
      ? await storage.getSignedDownloadUrl(params.buildId, params.fileName, ttlSec, contentType)
      : await storage.getSignedDownloadUrl(params.buildId, params.fileName, ttlSec);

  if (!url) {
    return {
      ok: false,
      code: 'UNSUPPORTED',
      error: 'Cloud storage signed URL generation is not configured.',
    };
  }

  return { ok: true, url, expiresInSeconds: ttlSec, contentType };
}

/**
 * Backward-compatible helper returning Buffer metadata or null.
 */
export async function readBuildArtifact(
  buildId: string,
  fileName: string,
  expectedSha256?: string
): Promise<{
  buffer: Buffer;
  fileName: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
} | null> {
  const res = await readVerifiedBuildArtifact(buildId, fileName, expectedSha256);
  if (!res.ok) return null;
  return {
    buffer: res.buffer,
    fileName: res.fileName,
    contentType: res.contentType,
    sizeBytes: res.sizeBytes,
    sha256: res.sha256,
  };
}

export function buildArtifactManifest(job: BuildJobRecord): ArtifactManifestResponse {
  return {
    buildId: job.buildId,
    projectId: job.projectId,
    fqbn: job.fqbn,
    lifecycleState: job.lifecycleState,
    generatedAt: job.completedAt ?? job.createdAt,
    artifacts: job.artifacts,
  };
}

/**
 * Deletes expired artifact directories older than ARTIFACT_RETENTION_MS.
 */
export async function pruneExpiredArtifacts(
  storageAdapter?: ArtifactStorageAdapter
): Promise<number> {
  const storage = storageAdapter ?? getActiveArtifactStorageAdapter();
  return storage.pruneExpiredBuilds(ARTIFACT_RETENTION_MS);
}

export async function deleteBuildArtifacts(
  buildId: string,
  storageAdapter?: ArtifactStorageAdapter
): Promise<void> {
  const storage = storageAdapter ?? getActiveArtifactStorageAdapter();
  await storage.deleteBuildObjects(buildId);
}
