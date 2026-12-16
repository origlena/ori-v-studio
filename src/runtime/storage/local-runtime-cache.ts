import type { FirmwareImage } from '../core/types';

const MAX_CACHE_ENTRIES = 8;
const MAX_TOTAL_CACHE_BYTES = 12 * 1024 * 1024; // 12 MB bounded browser firmware cache

interface CachedFirmwareEntry {
  key: string;
  firmware: FirmwareImage;
  cachedAt: number;
}

class LocalFirmwareRuntimeCache {
  private entries = new Map<string, CachedFirmwareEntry>();

  private makeKey(buildId: string, fileName: string, sha256?: string): string {
    return `${buildId}:${fileName}:${sha256 ?? ''}`;
  }

  get(buildId: string, fileName: string, sha256?: string): FirmwareImage | null {
    const key = this.makeKey(buildId, fileName, sha256);
    const hit = this.entries.get(key);
    if (!hit) return null;
    // Refresh LRU order
    this.entries.delete(key);
    this.entries.set(key, hit);
    return hit.firmware;
  }

  set(buildId: string, firmware: FirmwareImage): void {
    const key = this.makeKey(buildId, firmware.fileName, firmware.sha256);
    this.entries.set(key, { key, firmware, cachedAt: Date.now() });
    this.enforceLimits();
  }

  clear(): void {
    this.entries.clear();
  }

  private enforceLimits(): void {
    let totalBytes = 0;
    for (const item of this.entries.values()) {
      totalBytes += item.firmware.data.byteLength;
    }

    while (this.entries.size > MAX_CACHE_ENTRIES || totalBytes > MAX_TOTAL_CACHE_BYTES) {
      const oldestKey = this.entries.keys().next().value;
      if (!oldestKey) break;
      const removed = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (removed) {
        totalBytes -= removed.firmware.data.byteLength;
      }
    }
  }
}

export const localFirmwareCache = new LocalFirmwareRuntimeCache();
