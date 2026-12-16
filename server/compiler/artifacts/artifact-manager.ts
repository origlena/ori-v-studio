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

export const ARTIFACT_ROOT_DIR = path.join(os.tmpdir(), 'oriv-artifacts');
export const MAX_ARTIFACT_BYTES = 8 * 1024 * 1024; // 8 MB single artifact cap
export const MAX_BUILD_TOTAL_ARTIFACT_BYTES = 16 * 1024 * 1024; // 16 MB per build cap
export const ARTIFACT_RETENTION_MS = 6 * 60 * 60 * 1000; // 6 hours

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

function getBuildArtifactDir(buildId: string): string {
  if (!SAFE_BUILD_ID_RE.test(buildId)) {
    throw new Error('Invalid buildId for artifact storage.');
  }
  const resolved = path.resolve(ARTIFACT_ROOT_DIR, buildId);
  if (!resolved.startsWith(path.resolve(ARTIFACT_ROOT_DIR) + path.sep)) {
    throw new Error('Artifact directory escapes storage root.');
  }
  return resolved;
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
}): Promise<{
  artifacts: FirmwareArtifactMetadata[];
  validationErrors: string[];
}> {
  const destDir = getBuildArtifactDir(params.buildId);
  await fs.mkdir(destDir, { recursive: true, mode: 0o700 });

  const resolvedSourceRoot = path.resolve(params.sourceOutputDir);
  const artifacts: FirmwareArtifactMetadata[] = [];
  const validationErrors: string[] = [];
  const expiresAt = new Date(Date.now() + ARTIFACT_RETENTION_MS).toISOString();
  let totalStoredBytes = 0;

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
        `Artifact ${baseName} size (${lstat.size} bytes) is outside allowed bounds (1 B - 8 MB).`
      );
      continue;
    }

    if (totalStoredBytes + lstat.size > MAX_BUILD_TOTAL_ARTIFACT_BYTES) {
      validationErrors.push(
        `Total artifacts for build ${params.buildId} exceed the 16 MB storage cap.`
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

    const destPath = path.resolve(destDir, normalizedFileName);
    if (!destPath.startsWith(destDir + path.sep)) {
      continue;
    }

    await fs.writeFile(destPath, buffer, { mode: 0o600 });
    totalStoredBytes += buffer.length;

    const sha256 = computeSha256Hex(buffer);
    const isPrimary =
      ext === params.primaryExtension && !isBootloader && !isPartitions && !isMerged;
    artifacts.push({
      fileName: normalizedFileName,
      extension: ext,
      sizeBytes: buffer.length,
      sha256,
      contentType: CONTENT_TYPE_BY_EXT[ext],
      isPrimary,
      validated: true,
      expiresAt,
    });
  }

  return { artifacts, validationErrors };
}

/**
 * Generates and stores a verified JSON build report artifact (`build-report.json`)
 * alongside compiled firmware binaries.
 */
export async function storeBuildReportArtifact(
  buildId: string,
  report: Record<string, unknown>
): Promise<FirmwareArtifactMetadata> {
  const destDir = getBuildArtifactDir(buildId);
  await fs.mkdir(destDir, { recursive: true, mode: 0o700 });

  const fileName = 'build-report.json';
  const payload = JSON.stringify(report, null, 2);
  const buffer = Buffer.from(payload, 'utf8');
  const check = validateBuildReportJsonBuffer(buffer);
  if (!check.valid) {
    throw new Error(check.reason || 'Invalid build report JSON.');
  }

  const destPath = path.resolve(destDir, fileName);
  if (!destPath.startsWith(destDir + path.sep)) {
    throw new Error('Build report destination escapes storage root.');
  }

  await fs.writeFile(destPath, buffer, { mode: 0o600 });
  return {
    fileName,
    extension: '.json',
    sizeBytes: buffer.length,
    sha256: computeSha256Hex(buffer),
    contentType: CONTENT_TYPE_BY_EXT['.json'],
    isPrimary: false,
    validated: true,
    expiresAt: new Date(Date.now() + ARTIFACT_RETENTION_MS).toISOString(),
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
  expectedSha256?: string
): Promise<ReadArtifactResult> {
  if (!SAFE_BUILD_ID_RE.test(buildId) || !SAFE_ARTIFACT_NAME_RE.test(fileName)) {
    return {
      ok: false,
      code: 'INVALID_REQUEST',
      error: 'Invalid buildId or artifact file name.',
    };
  }

  const dir = getBuildArtifactDir(buildId);
  const target = path.resolve(dir, fileName);
  if (!target.startsWith(dir + path.sep)) {
    return {
      ok: false,
      code: 'INVALID_REQUEST',
      error: 'Artifact path escapes storage directory.',
    };
  }

  try {
    const lstat = await fs.lstat(target);
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      return {
        ok: false,
        code: 'SYMLINK_REJECTED',
        error: 'Artifact rejected because storage entry is not a regular file.',
      };
    }
    if (lstat.size === 0 || lstat.size > MAX_ARTIFACT_BYTES) {
      return {
        ok: false,
        code: 'NOT_FOUND',
        error: 'Artifact file size is out of allowed bounds.',
      };
    }

    const buffer = await fs.readFile(target);
    const actualSha256 = computeSha256Hex(buffer);

    if (expectedSha256 && actualSha256 !== expectedSha256) {
      return {
        ok: false,
        code: 'INTEGRITY_MISMATCH',
        error: 'Firmware artifact failed SHA-256 integrity verification during download.',
      };
    }

    const ext = path.extname(fileName).toLowerCase() as FirmwareArtifactExtension;
    return {
      ok: true,
      buffer,
      fileName,
      contentType: CONTENT_TYPE_BY_EXT[ext] ?? 'application/octet-stream',
      sizeBytes: buffer.length,
      sha256: actualSha256,
    };
  } catch {
    return {
      ok: false,
      code: 'NOT_FOUND',
      error: 'Artifact has expired or is no longer present in temporary build storage.',
    };
  }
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
export async function pruneExpiredArtifacts(): Promise<number> {
  let removed = 0;
  try {
    const entries = await fs.readdir(ARTIFACT_ROOT_DIR, { withFileTypes: true });
    const now = Date.now();
    for (const entry of entries) {
      if (!entry.isDirectory() || !SAFE_BUILD_ID_RE.test(entry.name)) continue;
      const fullPath = path.join(ARTIFACT_ROOT_DIR, entry.name);
      const stat = await fs.stat(fullPath);
      if (now - stat.mtimeMs > ARTIFACT_RETENTION_MS) {
        await fs.rm(fullPath, { recursive: true, force: true });
        removed += 1;
      }
    }
  } catch {
    // Artifact directory not yet created
  }
  return removed;
}
