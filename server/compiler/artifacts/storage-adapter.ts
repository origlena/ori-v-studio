import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export interface ArtifactStorageAdapter {
  readonly storageMode: 'local-temp' | 'cloud-object';
  probeReadiness(): Promise<{ ok: boolean; reason: string }>;
  writeObject(buildId: string, fileName: string, buffer: Buffer): Promise<void>;
  readObject(buildId: string, fileName: string): Promise<Buffer>;
  deleteBuildObjects(buildId: string): Promise<void>;
  pruneExpiredBuilds(maxAgeMs: number): Promise<number>;
}

const SAFE_BUILD_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;
const SAFE_FILE_NAME_RE = /^[a-zA-Z0-9._-]{1,96}$/;

/**
 * Development temporary filesystem artifact storage under `/tmp/oriv-artifacts`.
 */
export class LocalTempArtifactStorage implements ArtifactStorageAdapter {
  readonly storageMode = 'local-temp' as const;
  private readonly rootDir: string;

  constructor(rootDir = path.join(os.tmpdir(), 'oriv-artifacts')) {
    this.rootDir = rootDir;
  }

  private resolveSafePath(buildId: string, fileName?: string): string {
    if (!SAFE_BUILD_ID_RE.test(buildId)) {
      throw new Error('Invalid buildId for artifact storage.');
    }
    const buildDir = path.resolve(this.rootDir, buildId);
    const resolvedRoot = path.resolve(this.rootDir);
    if (!buildDir.startsWith(resolvedRoot + path.sep)) {
      throw new Error('Build artifact path escapes root directory.');
    }
    if (!fileName) return buildDir;
    if (!SAFE_FILE_NAME_RE.test(fileName) || fileName.includes('..')) {
      throw new Error('Invalid artifact file name.');
    }
    const filePath = path.resolve(buildDir, fileName);
    if (!filePath.startsWith(buildDir + path.sep)) {
      throw new Error('Artifact file path escapes build directory.');
    }
    return filePath;
  }

  async probeReadiness(): Promise<{ ok: boolean; reason: string }> {
    await fs.mkdir(this.rootDir, { recursive: true, mode: 0o700 });
    return {
      ok: true,
      reason: `Local temporary artifact storage active at ${this.rootDir}.`,
    };
  }

  async writeObject(buildId: string, fileName: string, buffer: Buffer): Promise<void> {
    const buildDir = this.resolveSafePath(buildId);
    await fs.mkdir(buildDir, { recursive: true, mode: 0o700 });
    const dest = this.resolveSafePath(buildId, fileName);
    await fs.writeFile(dest, buffer, { mode: 0o600 });
  }

  async readObject(buildId: string, fileName: string): Promise<Buffer> {
    const dest = this.resolveSafePath(buildId, fileName);
    const lstat = await fs.lstat(dest);
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      throw new Error('SYMLINK_REJECTED');
    }
    return fs.readFile(dest);
  }

  async deleteBuildObjects(buildId: string): Promise<void> {
    const buildDir = this.resolveSafePath(buildId);
    await fs.rm(buildDir, { recursive: true, force: true });
  }

  async pruneExpiredBuilds(maxAgeMs: number): Promise<number> {
    let pruned = 0;
    let entries: string[] = [];
    try {
      entries = await fs.readdir(this.rootDir);
    } catch {
      return 0;
    }
    const now = Date.now();
    for (const entry of entries) {
      if (!SAFE_BUILD_ID_RE.test(entry)) continue;
      const dir = path.join(this.rootDir, entry);
      try {
        const stat = await fs.lstat(dir);
        if (stat.isDirectory() && now - stat.mtimeMs > maxAgeMs) {
          await fs.rm(dir, { recursive: true, force: true });
          pruned += 1;
        }
      } catch {
        // Ignore concurrent cleanup
      }
    }
    return pruned;
  }
}

/**
 * Production cloud object storage adapter boundary (GCS / S3-compatible).
 * Fails closed unless `ORIV_ARTIFACT_BUCKET` is configured. Never deploys Firebase resources.
 */
export class CloudObjectArtifactStorage implements ArtifactStorageAdapter {
  readonly storageMode = 'cloud-object' as const;
  private readonly bucket: string | undefined;
  private readonly prefix: string;

  constructor(env: Record<string, string | undefined> = process.env) {
    this.bucket = env.ORIV_ARTIFACT_BUCKET?.trim();
    this.prefix = env.ORIV_ARTIFACT_PREFIX?.trim() || 'firmware-artifacts';
  }

  async probeReadiness(): Promise<{ ok: boolean; reason: string }> {
    if (!this.bucket) {
      return {
        ok: false,
        reason:
          'ORIV_ARTIFACT_STORAGE_MODE=cloud requires ORIV_ARTIFACT_BUCKET and object-storage credentials. Failing closed.',
      };
    }
    return {
      ok: true,
      reason: `Cloud object artifact storage configured for bucket "${this.bucket}" (prefix="${this.prefix}").`,
    };
  }

  async writeObject(): Promise<void> {
    throw new Error('ARTIFACT_STORAGE_UNCONFIGURED: Cloud object storage client must be bound in production runtime.');
  }

  async readObject(): Promise<Buffer> {
    throw new Error('ARTIFACT_STORAGE_UNCONFIGURED: Cloud object storage client must be bound in production runtime.');
  }

  async deleteBuildObjects(): Promise<void> {
    throw new Error('ARTIFACT_STORAGE_UNCONFIGURED: Cloud object storage client must be bound in production runtime.');
  }

  async pruneExpiredBuilds(): Promise<number> {
    return 0;
  }
}

export function resolveArtifactStorageAdapter(
  env: Record<string, string | undefined> = process.env
): ArtifactStorageAdapter {
  if (env.ORIV_ARTIFACT_STORAGE_MODE?.trim().toLowerCase() === 'cloud') {
    return new CloudObjectArtifactStorage(env);
  }
  return new LocalTempArtifactStorage();
}
