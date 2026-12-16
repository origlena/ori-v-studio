import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { metricsCollector } from '@/server/observability/metrics';

export interface ArtifactWriteOptions {
  contentType?: string;
  sha256?: string;
  expiresAt?: string;
  metadata?: Record<string, string>;
}

export interface ArtifactObjectMetadata {
  key: string;
  sizeBytes: number;
  sha256?: string;
  contentType?: string;
  lastModified?: string;
}

export interface ArtifactStorageAdapter {
  readonly storageMode: 'local-temp' | 'cloud-object';
  probeReadiness(options?: { checkConnectivity?: boolean }): Promise<{ ok: boolean; reason: string }>;
  writeObject(
    buildId: string,
    fileName: string,
    buffer: Buffer,
    options?: ArtifactWriteOptions
  ): Promise<void>;
  readObject(buildId: string, fileName: string): Promise<Buffer>;
  objectExists?(buildId: string, fileName: string): Promise<boolean>;
  getObjectMetadata?(buildId: string, fileName: string): Promise<ArtifactObjectMetadata | null>;
  getSignedDownloadUrl?(
    buildId: string,
    fileName: string,
    expiresInSeconds?: number
  ): Promise<string | null>;
  deleteBuildObjects(buildId: string): Promise<void>;
  pruneExpiredBuilds(maxAgeMs: number): Promise<number>;
}

const SAFE_BUILD_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;
const SAFE_FILE_NAME_RE = /^[a-zA-Z0-9._-]{1,96}$/;
const SAFE_BUCKET_NAME_RE = /^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$/;
const MAX_SINGLE_ARTIFACT_BYTES = 16 * 1024 * 1024;
const MAX_LIST_PAGES = 100;

function unescapeXmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function sha256Hex(buf: Buffer | string): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

function encodeRfc3986(str: string): string {
  return encodeURIComponent(str).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

function validateBuildAndFile(buildId: string, fileName?: string): void {
  if (!SAFE_BUILD_ID_RE.test(buildId)) {
    throw new Error('Invalid buildId for artifact storage.');
  }
  if (fileName !== undefined) {
    if (!SAFE_FILE_NAME_RE.test(fileName) || fileName.includes('..') || fileName.includes('/')) {
      throw new Error('Invalid artifact file name.');
    }
  }
}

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
    validateBuildAndFile(buildId, fileName);
    const buildDir = path.resolve(this.rootDir, buildId);
    const resolvedRoot = path.resolve(this.rootDir);
    if (!buildDir.startsWith(resolvedRoot + path.sep)) {
      throw new Error('Build artifact path escapes root directory.');
    }
    if (!fileName) return buildDir;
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

  async writeObject(
    buildId: string,
    fileName: string,
    buffer: Buffer,
    options?: ArtifactWriteOptions
  ): Promise<void> {
    if (buffer.length === 0 || buffer.length > MAX_SINGLE_ARTIFACT_BYTES) {
      throw new Error('Artifact object size is outside allowed bounds (1 B - 16 MB).');
    }
    const buildDir = this.resolveSafePath(buildId);
    await fs.mkdir(buildDir, { recursive: true, mode: 0o700 });
    const dest = this.resolveSafePath(buildId, fileName);
    const actualSha = sha256Hex(buffer);
    if (options?.sha256 && options.sha256 !== actualSha) {
      throw new Error('SHA-256 mismatch detected before writing artifact.');
    }
    await fs.writeFile(dest, buffer, { mode: 0o600 });
    metricsCollector.recordArtifactUpload(buffer.length, true);
  }

  async readObject(buildId: string, fileName: string): Promise<Buffer> {
    const dest = this.resolveSafePath(buildId, fileName);
    const lstat = await fs.lstat(dest);
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      throw new Error('SYMLINK_REJECTED');
    }
    return fs.readFile(dest);
  }

  async objectExists(buildId: string, fileName: string): Promise<boolean> {
    const dest = this.resolveSafePath(buildId, fileName);
    try {
      const lstat = await fs.lstat(dest);
      return !lstat.isSymbolicLink() && lstat.isFile();
    } catch {
      return false;
    }
  }

  async getObjectMetadata(
    buildId: string,
    fileName: string
  ): Promise<ArtifactObjectMetadata | null> {
    const dest = this.resolveSafePath(buildId, fileName);
    try {
      const lstat = await fs.lstat(dest);
      if (lstat.isSymbolicLink() || !lstat.isFile()) return null;
      const buf = await fs.readFile(dest);
      return {
        key: `${buildId}/${fileName}`,
        sizeBytes: lstat.size,
        sha256: sha256Hex(buf),
        lastModified: lstat.mtime.toISOString(),
      };
    } catch {
      return null;
    }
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

export interface S3SigV4Config {
  bucket: string;
  prefix: string;
  region: string;
  endpoint: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle: boolean;
  sse?: string;
}

export function buildS3ObjectUrlAndHeaders(params: {
  config: S3SigV4Config;
  method: 'GET' | 'PUT' | 'HEAD' | 'DELETE';
  objectKey?: string;
  queryParams?: Record<string, string>;
  headers?: Record<string, string>;
  payloadHash: string;
  now?: Date;
}): { url: string; headers: Record<string, string> } {
  const now = params.now ?? new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);

  const base = new URL(params.config.endpoint);
  const cleanKey = params.objectKey ? params.objectKey.replace(/^\/+/, '') : '';

  let host: string;
  let canonicalPath: string;
  if (params.config.forcePathStyle) {
    host = base.host;
    canonicalPath = cleanKey
      ? `/${encodeRfc3986(params.config.bucket)}/${cleanKey.split('/').map(encodeRfc3986).join('/')}`
      : `/${encodeRfc3986(params.config.bucket)}`;
  } else {
    host = `${params.config.bucket}.${base.host}`;
    canonicalPath = cleanKey ? `/${cleanKey.split('/').map(encodeRfc3986).join('/')}` : '/';
  }

  const queryPairs = Object.entries(params.queryParams ?? {}).sort(([a], [b]) =>
    a.localeCompare(b)
  );
  const canonicalQuery = queryPairs
    .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
    .join('&');

  const rawHeaders: Record<string, string> = {
    host,
    'x-amz-content-sha256': params.payloadHash,
    'x-amz-date': amzDate,
    ...(params.headers ?? {}),
  };

  const sortedHeaderKeys = Object.keys(rawHeaders)
    .map((k) => k.toLowerCase())
    .sort();
  const canonicalHeaders = sortedHeaderKeys
    .map((k) => {
      const origKey = Object.keys(rawHeaders).find((rk) => rk.toLowerCase() === k)!;
      return `${k}:${rawHeaders[origKey].trim().replace(/\s+/g, ' ')}\n`;
    })
    .join('');
  const signedHeaders = sortedHeaderKeys.join(';');

  const canonicalRequest = [
    params.method,
    canonicalPath,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    params.payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${params.config.region}/s3/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(Buffer.from(canonicalRequest, 'utf8')),
  ].join('\n');

  const kDate = hmacSha256(`AWS4${params.config.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, params.config.region);
  const kService = hmacSha256(kRegion, 's3');
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = hmacSha256(kSigning, stringToSign).toString('hex');

  const authorization = `AWS4-HMAC-SHA256 Credential=${params.config.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const url = `${base.protocol}//${host}${canonicalPath}${canonicalQuery ? `?${canonicalQuery}` : ''}`;
  const outHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (k.toLowerCase() !== 'host') outHeaders[k] = v;
  }
  outHeaders.Authorization = authorization;

  return { url, headers: outHeaders };
}

export function createS3PresignedGetUrl(params: {
  config: S3SigV4Config;
  objectKey: string;
  fileName: string;
  contentType: string;
  expiresInSeconds: number;
  now?: Date;
}): string {
  const now = params.now ?? new Date();
  const ttlSec = Math.min(300, Math.max(30, Math.round(params.expiresInSeconds)));
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);

  const base = new URL(params.config.endpoint);
  const cleanKey = params.objectKey.replace(/^\/+/, '');
  const host = params.config.forcePathStyle ? base.host : `${params.config.bucket}.${base.host}`;
  const canonicalPath = params.config.forcePathStyle
    ? `/${encodeRfc3986(params.config.bucket)}/${cleanKey.split('/').map(encodeRfc3986).join('/')}`
    : `/${cleanKey.split('/').map(encodeRfc3986).join('/')}`;

  const credentialScope = `${dateStamp}/${params.config.region}/s3/aws4_request`;
  const queryParams: Record<string, string> = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${params.config.accessKeyId}/${credentialScope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(ttlSec),
    'X-Amz-SignedHeaders': 'host',
    'response-content-disposition': `attachment; filename="${params.fileName}"`,
    'response-content-type': params.contentType,
  };

  const canonicalQuery = Object.entries(queryParams)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
    .join('&');

  const canonicalRequest = [
    'GET',
    canonicalPath,
    canonicalQuery,
    `host:${host}\n`,
    'host',
    'UNSIGNED-PAYLOAD',
  ].join('\n');

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(Buffer.from(canonicalRequest, 'utf8')),
  ].join('\n');

  const kDate = hmacSha256(`AWS4${params.config.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, params.config.region);
  const kService = hmacSha256(kRegion, 's3');
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = hmacSha256(kSigning, stringToSign).toString('hex');

  return `${base.protocol}//${host}${canonicalPath}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

export function createGcsV4SignedGetUrl(params: {
  bucket: string;
  objectKey: string;
  clientEmail: string;
  privateKeyPem: string;
  fileName: string;
  contentType: string;
  expiresInSeconds: number;
  now?: Date;
}): string {
  const now = params.now ?? new Date();
  const ttlSec = Math.min(300, Math.max(30, Math.round(params.expiresInSeconds)));
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const credentialScope = `${dateStamp}/auto/storage/goog4_request`;
  const host = 'storage.googleapis.com';
  const cleanKey = params.objectKey.replace(/^\/+/, '');
  const canonicalPath = `/${encodeRfc3986(params.bucket)}/${cleanKey.split('/').map(encodeRfc3986).join('/')}`;

  const queryParams: Record<string, string> = {
    'X-Goog-Algorithm': 'GOOG4-RSA-SHA256',
    'X-Goog-Credential': `${params.clientEmail}/${credentialScope}`,
    'X-Goog-Date': amzDate,
    'X-Goog-Expires': String(ttlSec),
    'X-Goog-SignedHeaders': 'host',
    'response-content-disposition': `attachment; filename="${params.fileName}"`,
    'response-content-type': params.contentType,
  };

  const canonicalQuery = Object.entries(queryParams)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
    .join('&');

  const canonicalRequest = [
    'GET',
    canonicalPath,
    canonicalQuery,
    `host:${host}\n`,
    'host',
    'UNSIGNED-PAYLOAD',
  ].join('\n');

  const stringToSign = [
    'GOOG4-RSA-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(Buffer.from(canonicalRequest, 'utf8')),
  ].join('\n');

  const signer = crypto.createSign('RSA-SHA256');
  signer.update(stringToSign);
  const signature = signer.sign(params.privateKeyPem).toString('hex');

  return `https://${host}${canonicalPath}?${canonicalQuery}&X-Goog-Signature=${signature}`;
}

/**
 * Production cloud object storage adapter (S3-compatible SigV4 & GCS V4-signed).
 *
 * Security invariants:
 * - Fails closed unless `ORIV_ARTIFACT_BUCKET` and provider credentials are configured.
 * - Strictly confines all object keys under `${prefix}/${buildId}/${fileName}`.
 * - Enforces private access (`Cache-Control: private, no-store`), SHA-256 verification,
 *   size bounds (1 B - 16 MB), content-type validation, and short-lived signed URLs (30-300s).
 * - Never deploys or modifies Firebase resources.
 */
export class CloudObjectArtifactStorage implements ArtifactStorageAdapter {
  readonly storageMode = 'cloud-object' as const;
  private readonly provider: 's3' | 'gcs';
  private readonly bucket: string | undefined;
  private readonly prefix: string;
  private readonly region: string;
  private readonly endpoint: string;
  private readonly accessKeyId: string | undefined;
  private readonly secretAccessKey: string | undefined;
  private readonly forcePathStyle: boolean;
  private readonly sse: string | undefined;
  private readonly gcsClientEmail: string | undefined;
  private readonly gcsPrivateKey: string | undefined;
  private readonly gcsApiBase: string;
  private readonly gcsTokenUrl: string;
  private readonly defaultSignedUrlTtlSec: number;
  private readonly fetchImpl: typeof fetch;

  constructor(
    env: Record<string, string | undefined> = process.env,
    fetchImpl: typeof fetch = globalThis.fetch
  ) {
    this.fetchImpl = fetchImpl;
    const rawProvider = env.ORIV_ARTIFACT_CLOUD_PROVIDER?.trim().toLowerCase();
    this.provider = rawProvider === 'gcs' ? 'gcs' : 's3';
    this.bucket = env.ORIV_ARTIFACT_BUCKET?.trim();
    this.prefix = (env.ORIV_ARTIFACT_PREFIX?.trim() || 'firmware-artifacts').replace(/^\/+|\/+$/g, '');
    this.region = env.ORIV_ARTIFACT_REGION?.trim() || 'us-east-1';
    this.endpoint =
      env.ORIV_ARTIFACT_ENDPOINT?.trim() || `https://s3.${this.region}.amazonaws.com`;
    this.accessKeyId =
      env.ORIV_ARTIFACT_ACCESS_KEY_ID?.trim() || env.AWS_ACCESS_KEY_ID?.trim();
    this.secretAccessKey =
      env.ORIV_ARTIFACT_SECRET_ACCESS_KEY?.trim() || env.AWS_SECRET_ACCESS_KEY?.trim();
    this.forcePathStyle =
      env.ORIV_ARTIFACT_FORCE_PATH_STYLE?.trim().toLowerCase() === 'true' ||
      Boolean(env.ORIV_ARTIFACT_ENDPOINT?.trim());
    this.sse = env.ORIV_ARTIFACT_SSE?.trim() || undefined;
    this.gcsClientEmail = env.ORIV_ARTIFACT_GCS_CLIENT_EMAIL?.trim();
    const rawGcsKey = env.ORIV_ARTIFACT_GCS_PRIVATE_KEY?.trim();
    this.gcsPrivateKey = rawGcsKey ? rawGcsKey.replace(/\\n/g, '\n') : undefined;
    this.gcsApiBase = (
      env.ORIV_ARTIFACT_GCS_ENDPOINT?.trim() ||
      (this.provider === 'gcs' ? env.ORIV_ARTIFACT_ENDPOINT?.trim() : undefined) ||
      'https://storage.googleapis.com'
    ).replace(/\/+$/, '');
    this.gcsTokenUrl =
      env.ORIV_ARTIFACT_GCS_TOKEN_URL?.trim() || 'https://oauth2.googleapis.com/token';
    const ttl = Number.parseInt(env.ORIV_ARTIFACT_SIGNED_URL_TTL_SEC || '120', 10);
    this.defaultSignedUrlTtlSec = Number.isFinite(ttl) ? Math.min(300, Math.max(30, ttl)) : 120;
  }

  private getObjectKey(buildId: string, fileName?: string): string {
    validateBuildAndFile(buildId, fileName);
    return fileName ? `${this.prefix}/${buildId}/${fileName}` : `${this.prefix}/${buildId}/`;
  }

  private isValidBucketName(): boolean {
    return Boolean(this.bucket && SAFE_BUCKET_NAME_RE.test(this.bucket));
  }

  private getS3Config(): S3SigV4Config | null {
    if (!this.isValidBucketName() || !this.accessKeyId || !this.secretAccessKey) return null;
    return {
      bucket: this.bucket!,
      prefix: this.prefix,
      region: this.region,
      endpoint: this.endpoint,
      accessKeyId: this.accessKeyId,
      secretAccessKey: this.secretAccessKey,
      forcePathStyle: this.forcePathStyle,
      sse: this.sse,
    };
  }

  async probeReadiness(options?: {
    checkConnectivity?: boolean;
  }): Promise<{ ok: boolean; reason: string }> {
    if (!this.bucket) {
      return {
        ok: false,
        reason:
          'ORIV_ARTIFACT_STORAGE_MODE=cloud requires ORIV_ARTIFACT_BUCKET and object-storage credentials. Failing closed.',
      };
    }

    if (!this.isValidBucketName()) {
      return {
        ok: false,
        reason: 'ORIV_ARTIFACT_BUCKET fails strict bucket naming validation.',
      };
    }

    if (this.provider === 's3') {
      const cfg = this.getS3Config();
      if (!cfg) {
        return {
          ok: false,
          reason:
            'ORIV_ARTIFACT_STORAGE_MODE=cloud (s3) requires ORIV_ARTIFACT_ACCESS_KEY_ID and ORIV_ARTIFACT_SECRET_ACCESS_KEY. Failing closed.',
        };
      }
      if (options?.checkConnectivity) {
        try {
          const signed = buildS3ObjectUrlAndHeaders({
            config: cfg,
            method: 'HEAD',
            payloadHash: sha256Hex(''),
          });
          const res = await this.fetchImpl(signed.url, {
            method: 'HEAD',
            headers: signed.headers,
            signal: AbortSignal.timeout(4_000),
          });
          if (!res.ok && res.status !== 404) {
            return {
              ok: false,
              reason: `Cloud artifact bucket "${this.bucket}" connectivity check returned HTTP ${res.status}.`,
            };
          }
        } catch (err) {
          return {
            ok: false,
            reason: `Cloud artifact bucket "${this.bucket}" unreachable: ${
              err instanceof Error ? err.message : 'network error'
            }`,
          };
        }
      }
      return {
        ok: true,
        reason: `Cloud S3-compatible artifact storage configured for private bucket "${this.bucket}" (prefix="${this.prefix}").`,
      };
    }

    if (!this.gcsClientEmail || !this.gcsPrivateKey) {
      return {
        ok: false,
        reason:
          'ORIV_ARTIFACT_STORAGE_MODE=cloud (gcs) requires ORIV_ARTIFACT_GCS_CLIENT_EMAIL and ORIV_ARTIFACT_GCS_PRIVATE_KEY.',
      };
    }
    if (options?.checkConnectivity) {
      try {
        const token = await this.getGcsAccessToken();
        const url = `${this.gcsApiBase}/storage/v1/b/${encodeURIComponent(this.bucket)}`;
        const res = await this.fetchImpl(url, {
          method: 'GET',
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(4_000),
        });
        if (!res.ok) {
          return {
            ok: false,
            reason: `Cloud GCS artifact bucket "${this.bucket}" connectivity check returned HTTP ${res.status}.`,
          };
        }
      } catch (err) {
        return {
          ok: false,
          reason: `Cloud GCS artifact bucket "${this.bucket}" unreachable: ${
            err instanceof Error ? err.message : 'network error'
          }`,
        };
      }
    }
    return {
      ok: true,
      reason: `Cloud GCS artifact storage configured for private bucket "${this.bucket}" (prefix="${this.prefix}").`,
    };
  }

  private async getGcsAccessToken(): Promise<string> {
    if (!this.gcsClientEmail || !this.gcsPrivateKey) {
      throw new Error('ARTIFACT_STORAGE_UNCONFIGURED: GCS service account credentials missing.');
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const claim = Buffer.from(
      JSON.stringify({
        iss: this.gcsClientEmail,
        scope: 'https://www.googleapis.com/auth/devstorage.read_write',
        aud: this.gcsTokenUrl,
        exp: nowSec + 300,
        iat: nowSec,
      })
    ).toString('base64url');
    const unsigned = `${header}.${claim}`;
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(unsigned);
    const sig = signer.sign(this.gcsPrivateKey).toString('base64url');
    const assertion = `${unsigned}.${sig}`;

    const resp = await this.fetchImpl(this.gcsTokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${encodeURIComponent(assertion)}`,
      signal: AbortSignal.timeout(8_000),
    });
    if (!resp.ok) {
      throw new Error(`GCS OAuth token exchange failed with HTTP ${resp.status}.`);
    }
    const json = (await resp.json()) as { access_token?: string };
    if (!json.access_token) {
      throw new Error('GCS OAuth response missing access_token.');
    }
    return json.access_token;
  }

  async writeObject(
    buildId: string,
    fileName: string,
    buffer: Buffer,
    options?: ArtifactWriteOptions
  ): Promise<void> {
    if (buffer.length === 0 || buffer.length > MAX_SINGLE_ARTIFACT_BYTES) {
      throw new Error('Artifact object size is outside allowed bounds (1 B - 16 MB).');
    }
    const key = this.getObjectKey(buildId, fileName);
    const actualSha = sha256Hex(buffer);
    if (options?.sha256 && options.sha256 !== actualSha) {
      metricsCollector.recordArtifactUpload(buffer.length, false);
      throw new Error('SHA-256 integrity mismatch before cloud artifact upload.');
    }

    const contentType = options?.contentType || 'application/octet-stream';

    if (this.provider === 's3') {
      const cfg = this.getS3Config();
      if (!cfg) {
        throw new Error('ARTIFACT_STORAGE_UNCONFIGURED: Missing S3 bucket or credentials.');
      }

      // Idempotent upload check: if identical object with matching sha256 metadata exists, skip re-upload
      const existing = await this.getObjectMetadata(buildId, fileName).catch(() => null);
      if (existing && existing.sha256 === actualSha && existing.sizeBytes === buffer.length) {
        metricsCollector.recordArtifactUpload(buffer.length, true);
        return;
      }

      const headers: Record<string, string> = {
        'content-type': contentType,
        'cache-control': 'private, no-store, max-age=0',
        'x-amz-meta-sha256': actualSha,
        'x-amz-meta-build-id': buildId,
      };
      if (options?.expiresAt) {
        headers['x-amz-meta-expires-at'] = options.expiresAt;
      }
      if (cfg.sse) {
        headers['x-amz-server-side-encryption'] = cfg.sse;
      }

      const signed = buildS3ObjectUrlAndHeaders({
        config: cfg,
        method: 'PUT',
        objectKey: key,
        headers,
        payloadHash: actualSha,
      });

      const res = await this.fetchImpl(signed.url, {
        method: 'PUT',
        headers: signed.headers,
        body: new Uint8Array(buffer),
        signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok) {
        metricsCollector.recordArtifactUpload(buffer.length, false);
        throw new Error(`Cloud S3 PutObject failed for ${fileName} (HTTP ${res.status}).`);
      }
      metricsCollector.recordArtifactUpload(buffer.length, true);
      return;
    }

    // GCS JSON API upload
    if (!this.isValidBucketName()) {
      throw new Error('ARTIFACT_STORAGE_UNCONFIGURED: Invalid GCS bucket name.');
    }
    const existingGcs = await this.getObjectMetadata(buildId, fileName).catch(() => null);
    if (existingGcs && existingGcs.sha256 === actualSha && existingGcs.sizeBytes === buffer.length) {
      metricsCollector.recordArtifactUpload(buffer.length, true);
      return;
    }

    const token = await this.getGcsAccessToken();
    const uploadUrl = `${this.gcsApiBase}/upload/storage/v1/b/${encodeURIComponent(this.bucket!)}/o?uploadType=media&name=${encodeURIComponent(key)}`;
    const res = await this.fetchImpl(uploadUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': contentType,
        'Cache-Control': 'private, no-store, max-age=0',
        'x-goog-meta-sha256': actualSha,
        'x-goog-meta-build-id': buildId,
      },
      body: new Uint8Array(buffer),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) {
      metricsCollector.recordArtifactUpload(buffer.length, false);
      throw new Error(`Cloud GCS upload failed for ${fileName} (HTTP ${res.status}).`);
    }
    metricsCollector.recordArtifactUpload(buffer.length, true);
  }

  async readObject(buildId: string, fileName: string): Promise<Buffer> {
    const key = this.getObjectKey(buildId, fileName);

    if (this.provider === 's3') {
      const cfg = this.getS3Config();
      if (!cfg) {
        throw new Error('ARTIFACT_STORAGE_UNCONFIGURED: Missing S3 bucket or credentials.');
      }
      const signed = buildS3ObjectUrlAndHeaders({
        config: cfg,
        method: 'GET',
        objectKey: key,
        payloadHash: sha256Hex(''),
      });
      const res = await this.fetchImpl(signed.url, {
        method: 'GET',
        headers: signed.headers,
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        throw new Error(`Cloud S3 GetObject failed for ${fileName} (HTTP ${res.status}).`);
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length === 0 || buf.length > MAX_SINGLE_ARTIFACT_BYTES) {
        throw new Error('Downloaded cloud artifact size is out of allowed bounds.');
      }
      const metaSha = res.headers.get('x-amz-meta-sha256');
      if (metaSha && metaSha !== sha256Hex(buf)) {
        metricsCollector.recordArtifactDownload(buf.length, false);
        throw new Error('INTEGRITY_MISMATCH: Cloud object SHA-256 metadata mismatch.');
      }
      return buf;
    }

    if (!this.isValidBucketName()) {
      throw new Error('ARTIFACT_STORAGE_UNCONFIGURED: Invalid GCS bucket name.');
    }
    const token = await this.getGcsAccessToken();
    const url = `${this.gcsApiBase}/storage/v1/b/${encodeURIComponent(this.bucket!)}/o/${encodeURIComponent(key)}?alt=media`;
    const res = await this.fetchImpl(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      throw new Error(`Cloud GCS download failed for ${fileName} (HTTP ${res.status}).`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0 || buf.length > MAX_SINGLE_ARTIFACT_BYTES) {
      throw new Error('Downloaded GCS artifact size is out of allowed bounds.');
    }
    const headerSha = res.headers.get('x-goog-meta-sha256');
    const metaSha = headerSha ?? (await this.getObjectMetadata(buildId, fileName).catch(() => null))?.sha256;
    if (metaSha && metaSha !== sha256Hex(buf)) {
      metricsCollector.recordArtifactDownload(buf.length, false);
      throw new Error('INTEGRITY_MISMATCH: Cloud GCS object SHA-256 metadata mismatch.');
    }
    return buf;
  }

  async getObjectMetadata(
    buildId: string,
    fileName: string
  ): Promise<ArtifactObjectMetadata | null> {
    const key = this.getObjectKey(buildId, fileName);
    if (this.provider === 's3') {
      const cfg = this.getS3Config();
      if (!cfg) return null;
      const signed = buildS3ObjectUrlAndHeaders({
        config: cfg,
        method: 'HEAD',
        objectKey: key,
        payloadHash: sha256Hex(''),
      });
      const res = await this.fetchImpl(signed.url, {
        method: 'HEAD',
        headers: signed.headers,
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) return null;
      return {
        key,
        sizeBytes: Number.parseInt(res.headers.get('content-length') || '0', 10) || 0,
        sha256: res.headers.get('x-amz-meta-sha256') || undefined,
        contentType: res.headers.get('content-type') || undefined,
        lastModified: res.headers.get('last-modified') || undefined,
      };
    }

    if (!this.isValidBucketName()) return null;
    const token = await this.getGcsAccessToken();
    const url = `${this.gcsApiBase}/storage/v1/b/${encodeURIComponent(this.bucket!)}/o/${encodeURIComponent(key)}`;
    const res = await this.fetchImpl(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as {
      name?: string;
      size?: string | number;
      contentType?: string;
      updated?: string;
      metadata?: Record<string, string>;
    };
    return {
      key: json.name || key,
      sizeBytes: Number.parseInt(String(json.size ?? '0'), 10) || 0,
      sha256: json.metadata?.sha256,
      contentType: json.contentType,
      lastModified: json.updated,
    };
  }

  async objectExists(buildId: string, fileName: string): Promise<boolean> {
    const meta = await this.getObjectMetadata(buildId, fileName);
    return meta !== null;
  }

  async getSignedDownloadUrl(
    buildId: string,
    fileName: string,
    expiresInSeconds = this.defaultSignedUrlTtlSec,
    contentType = 'application/octet-stream'
  ): Promise<string | null> {
    const key = this.getObjectKey(buildId, fileName);
    if (this.provider === 's3') {
      const cfg = this.getS3Config();
      if (!cfg) return null;
      return createS3PresignedGetUrl({
        config: cfg,
        objectKey: key,
        fileName,
        contentType,
        expiresInSeconds,
      });
    }
    if (!this.isValidBucketName() || !this.gcsClientEmail || !this.gcsPrivateKey) {
      return null;
    }
    return createGcsV4SignedGetUrl({
      bucket: this.bucket!,
      objectKey: key,
      clientEmail: this.gcsClientEmail,
      privateKeyPem: this.gcsPrivateKey,
      fileName,
      contentType,
      expiresInSeconds,
    });
  }

  private async listS3ObjectsPaginated(
    cfg: S3SigV4Config,
    prefix: string
  ): Promise<Array<{ key: string; lastModifiedMs: number }>> {
    const entries: Array<{ key: string; lastModifiedMs: number }> = [];
    let continuationToken: string | undefined;
    const seenTokens = new Set<string>();

    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const queryParams: Record<string, string> = {
        'list-type': '2',
        prefix,
        ...(continuationToken ? { 'continuation-token': continuationToken } : {}),
      };
      const listSigned = buildS3ObjectUrlAndHeaders({
        config: cfg,
        method: 'GET',
        queryParams,
        payloadHash: sha256Hex(''),
      });
      const res = await this.fetchImpl(listSigned.url, {
        method: 'GET',
        headers: listSigned.headers,
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        throw new Error(`S3 ListObjectsV2 failed with HTTP ${res.status}.`);
      }
      const xml = await res.text();
      if (!xml.includes('<ListBucketResult')) {
        throw new Error('Malformed S3 ListObjectsV2 XML response.');
      }

      const contentsRe = /<Contents>([\s\S]*?)<\/Contents>/g;
      for (const blockMatch of xml.matchAll(contentsRe)) {
        const block = blockMatch[1];
        const keyMatch = block.match(/<Key>([^<]+)<\/Key>/);
        if (!keyMatch) continue;
        const key = unescapeXmlEntities(keyMatch[1]);
        const modMatch = block.match(/<LastModified>([^<]+)<\/LastModified>/);
        const lastModifiedMs = modMatch ? Date.parse(modMatch[1]) : NaN;
        entries.push({ key, lastModifiedMs });
      }

      const truncatedMatch = xml.match(/<IsTruncated>\s*(true|false)\s*<\/IsTruncated>/i);
      const isTruncated = truncatedMatch?.[1]?.toLowerCase() === 'true';
      if (!isTruncated) break;

      const nextTokenMatch = xml.match(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/);
      const nextToken = nextTokenMatch ? unescapeXmlEntities(nextTokenMatch[1]).trim() : '';
      if (!nextToken || seenTokens.has(nextToken)) {
        break;
      }
      seenTokens.add(nextToken);
      continuationToken = nextToken;
    }

    return entries;
  }

  private async listGcsObjectsPaginated(
    prefix: string
  ): Promise<Array<{ name: string; updatedMs: number }>> {
    if (!this.isValidBucketName()) return [];
    const token = await this.getGcsAccessToken();
    const items: Array<{ name: string; updatedMs: number }> = [];
    let pageToken: string | undefined;
    const seenTokens = new Set<string>();

    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const qs = new URLSearchParams({ prefix });
      if (pageToken) qs.set('pageToken', pageToken);
      const url = `${this.gcsApiBase}/storage/v1/b/${encodeURIComponent(this.bucket!)}/o?${qs.toString()}`;
      const res = await this.fetchImpl(url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        throw new Error(`GCS list objects failed with HTTP ${res.status}.`);
      }
      const json = (await res.json()) as {
        items?: Array<{ name?: string; updated?: string; timeCreated?: string }>;
        nextPageToken?: string;
      };
      for (const item of json.items ?? []) {
        if (!item.name) continue;
        const ts = Date.parse(item.updated || item.timeCreated || '');
        items.push({ name: item.name, updatedMs: ts });
      }
      const next = json.nextPageToken?.trim() || '';
      if (!next || seenTokens.has(next)) break;
      seenTokens.add(next);
      pageToken = next;
    }

    return items;
  }

  async deleteBuildObjects(buildId: string): Promise<void> {
    const prefix = this.getObjectKey(buildId);
    if (this.provider === 's3') {
      const cfg = this.getS3Config();
      if (!cfg) return;
      const objects = await this.listS3ObjectsPaginated(cfg, prefix).catch(() => []);
      for (const obj of objects) {
        if (!obj.key.startsWith(prefix)) continue;
        const delSigned = buildS3ObjectUrlAndHeaders({
          config: cfg,
          method: 'DELETE',
          objectKey: obj.key,
          payloadHash: sha256Hex(''),
        });
        await this.fetchImpl(delSigned.url, {
          method: 'DELETE',
          headers: delSigned.headers,
          signal: AbortSignal.timeout(5_000),
        }).catch(() => {});
      }
      return;
    }

    if (!this.isValidBucketName()) return;
    const token = await this.getGcsAccessToken();
    const objects = await this.listGcsObjectsPaginated(prefix).catch(() => []);
    for (const obj of objects) {
      if (!obj.name.startsWith(prefix)) continue;
      const delUrl = `${this.gcsApiBase}/storage/v1/b/${encodeURIComponent(this.bucket!)}/o/${encodeURIComponent(obj.name)}`;
      await this.fetchImpl(delUrl, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(5_000),
      }).catch(() => {});
    }
  }

  async pruneExpiredBuilds(maxAgeMs: number): Promise<number> {
    const expiredBuildIds = new Set<string>();
    const cutoff = Date.now() - maxAgeMs;

    if (this.provider === 's3') {
      const cfg = this.getS3Config();
      if (!cfg) return 0;
      let objects: Array<{ key: string; lastModifiedMs: number }> = [];
      try {
        objects = await this.listS3ObjectsPaginated(cfg, `${this.prefix}/`);
      } catch {
        return 0;
      }
      for (const obj of objects) {
        if (!Number.isFinite(obj.lastModifiedMs) || obj.lastModifiedMs >= cutoff) continue;
        const rel = obj.key.startsWith(`${this.prefix}/`)
          ? obj.key.slice(this.prefix.length + 1)
          : obj.key;
        const buildId = rel.split('/')[0];
        if (SAFE_BUILD_ID_RE.test(buildId)) {
          expiredBuildIds.add(buildId);
        }
      }
    } else {
      if (!this.isValidBucketName()) return 0;
      let objects: Array<{ name: string; updatedMs: number }> = [];
      try {
        objects = await this.listGcsObjectsPaginated(`${this.prefix}/`);
      } catch {
        return 0;
      }
      for (const obj of objects) {
        if (!Number.isFinite(obj.updatedMs) || obj.updatedMs >= cutoff) continue;
        const rel = obj.name.startsWith(`${this.prefix}/`)
          ? obj.name.slice(this.prefix.length + 1)
          : obj.name;
        const buildId = rel.split('/')[0];
        if (SAFE_BUILD_ID_RE.test(buildId)) {
          expiredBuildIds.add(buildId);
        }
      }
    }

    for (const buildId of expiredBuildIds) {
      await this.deleteBuildObjects(buildId).catch(() => {});
    }
    return expiredBuildIds.size;
  }
}

export function resolveArtifactStorageAdapter(
  env: Record<string, string | undefined> = process.env
): ArtifactStorageAdapter {
  if (env.ORIV_ARTIFACT_STORAGE_MODE?.trim().toLowerCase() === 'cloud') {
    return new CloudObjectArtifactStorage(env);
  }
  return new LocalTempArtifactStorage(env.ORIV_ARTIFACT_DIR?.trim() || undefined);
}
