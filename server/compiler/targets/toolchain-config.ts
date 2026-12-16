import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type {
  Esp32ProvisioningPolicySummary,
  ProjectLibraryDependency,
} from '@/features/compiler/types/compiler.types';

const execFileAsync = promisify(execFile);

export const PINNED_TOOLCHAIN_VERSIONS = {
  arduinoCli: '1.6.0',
  avrCore: '1.8.8',
  esp32Core: '3.1.1',
} as const;

/**
 * Trusted manifest of pinned libraries baked into `workers/compile-worker/Dockerfile`.
 * Used when running container-isolated builds so user-supplied dependency arrays are
 * never trusted as proof of installation.
 */
export const TRUSTED_COMPILER_IMAGE_LIBRARIES: readonly ProjectLibraryDependency[] = [
  { name: 'Adafruit BME280 Library', version: '2.3.0' },
  { name: 'Adafruit BusIO', version: '1.17.4' },
  { name: 'Adafruit Unified Sensor', version: '1.2.0' },
  { name: 'ArduinoJson', version: '7.4.3' },
  { name: 'PubSubClient', version: '2.8.0' },
  { name: 'Servo', version: '1.3.0' },
] as const;

export async function readTrustedCompilerManifest(): Promise<ProjectLibraryDependency[]> {
  const paths = getToolchainPaths();
  const manifestPath = path.join(paths.rootDir, 'manifest.json');
  try {
    const raw = await fs.readFile(manifestPath, 'utf8');
    const parsed = JSON.parse(raw) as { libraries?: Array<{ name?: string; version?: string }> };
    if (Array.isArray(parsed.libraries) && parsed.libraries.length > 0) {
      return parsed.libraries
        .filter((l): l is { name: string; version: string } => Boolean(l.name && l.version))
        .map((l) => ({ name: l.name, version: l.version }));
    }
  } catch {
    // Host running Next.js without /opt/oriv-toolchain/manifest.json uses pinned Dockerfile manifest
  }
  return [...TRUSTED_COMPILER_IMAGE_LIBRARIES];
}

export const ESP32_CLASSIC_PROVISIONING_POLICY = {
  pinnedCoreVersion: PINNED_TOOLCHAIN_VERSIONS.esp32Core,
  targetArchitecture: 'xtensa-esp32' as const,
  excludedArchitectures: [
    'xtensa-esp-elf-s2',
    'xtensa-esp-elf-s3',
    'riscv32-esp-elf-c3',
    'riscv32-esp-elf-c6',
    'riscv32-esp-elf-h2',
  ] as const,
  minAvailableRamMiB: 2048,
  minAvailableDiskMiB: 2500,
  boardPackageIndexUrl:
    'https://espressif.github.io/arduino-esp32/package_esp32_index.json',
} as const;

export interface ToolchainPaths {
  rootDir: string;
  cliBin: string;
  dataDir: string;
  downloadsDir: string;
  userDir: string;
}

export interface InstalledCoreInfo {
  id: string;
  installedVersion: string;
  latestVersion: string;
  name: string;
}

export interface HostResourceBudget {
  totalRamMiB: number;
  freeRamMiB: number;
  availableDiskMiB: number | null;
  tmpFsRamBacked: boolean;
}

export function getToolchainPaths(): ToolchainPaths {
  const rootDir = process.env.ORIV_TOOLCHAIN_ROOT || '/opt/oriv-toolchain';
  return {
    rootDir,
    cliBin: process.env.ORIV_ARDUINO_CLI_BIN || path.join(rootDir, 'bin', 'arduino-cli'),
    dataDir: process.env.ORIV_ARDUINO_DATA_DIR || path.join(rootDir, 'data'),
    downloadsDir: process.env.ORIV_ARDUINO_DOWNLOADS_DIR || path.join(rootDir, 'downloads'),
    userDir: process.env.ORIV_ARDUINO_USER_DIR || path.join(rootDir, 'user'),
  };
}

export function buildToolchainEnv(paths: ToolchainPaths = getToolchainPaths()): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'production',
    PATH: `/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:${path.dirname(paths.cliBin)}`,
    HOME: '/tmp',
    TMPDIR: '/tmp',
    ARDUINO_DIRECTORIES_DATA: paths.dataDir,
    ARDUINO_DIRECTORIES_DOWNLOADS: paths.downloadsDir,
    ARDUINO_DIRECTORIES_USER: paths.userDir,
    ARDUINO_METRICS_ENABLED: 'false',
    ARDUINO_UPDATER_ENABLE_NOTIFICATION: 'false',
  };
}

export async function isExecutableFile(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

export async function probeArduinoCliVersion(): Promise<string | null> {
  const paths = getToolchainPaths();
  if (!(await isExecutableFile(paths.cliBin))) {
    return null;
  }
  try {
    const { stdout } = await execFileAsync(paths.cliBin, ['version', '--format', 'json'], {
      env: buildToolchainEnv(paths),
      timeout: 5_000,
    });
    const parsed = JSON.parse(stdout) as { VersionString?: string };
    return parsed.VersionString ?? null;
  } catch {
    return null;
  }
}

export async function listInstalledCores(): Promise<InstalledCoreInfo[]> {
  const paths = getToolchainPaths();
  if (!(await isExecutableFile(paths.cliBin))) {
    return [];
  }
  try {
    const { stdout } = await execFileAsync(paths.cliBin, ['core', 'list', '--format', 'json'], {
      env: buildToolchainEnv(paths),
      timeout: 8_000,
    });
    const parsed = JSON.parse(stdout) as {
      platforms?: Array<{
        id?: string;
        installed_version?: string;
        latest_version?: string;
        releases?: Record<string, { name?: string }>;
      }>;
    };
    const platforms = Array.isArray(parsed.platforms) ? parsed.platforms : [];
    return platforms
      .filter((p) => Boolean(p.id && p.installed_version))
      .map((p) => {
        const installedVersion = p.installed_version ?? '';
        const releaseName = p.releases?.[installedVersion]?.name ?? p.id ?? 'Unknown Core';
        return {
          id: p.id ?? '',
          installedVersion,
          latestVersion: p.latest_version ?? installedVersion,
          name: releaseName,
        };
      });
  } catch {
    return [];
  }
}

export async function listInstalledLibraries(): Promise<ProjectLibraryDependency[]> {
  const paths = getToolchainPaths();
  if (!(await isExecutableFile(paths.cliBin))) {
    return [];
  }
  try {
    const { stdout } = await execFileAsync(paths.cliBin, ['lib', 'list', '--format', 'json'], {
      env: buildToolchainEnv(paths),
      timeout: 8_000,
    });
    const parsed = JSON.parse(stdout) as {
      installed_libraries?: Array<{ library?: { name?: string; version?: string } }>;
    };
    const items = Array.isArray(parsed.installed_libraries) ? parsed.installed_libraries : [];
    return items
      .filter((i) => Boolean(i.library?.name && i.library?.version))
      .map((i) => ({
        name: i.library!.name!,
        version: i.library!.version!,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

export async function probeAvrGccVersion(): Promise<string | null> {
  const paths = getToolchainPaths();
  const avrToolsRoot = path.join(paths.dataDir, 'packages', 'arduino', 'tools', 'avr-gcc');
  try {
    const versions = await fs.readdir(avrToolsRoot);
    for (const ver of versions) {
      const bin = path.join(avrToolsRoot, ver, 'bin', 'avr-gcc');
      if (await isExecutableFile(bin)) {
        const { stdout } = await execFileAsync(bin, ['--version'], { timeout: 4_000 });
        return stdout.split('\n')[0]?.trim() || `avr-gcc ${ver}`;
      }
    }
  } catch {
    // avr-gcc not installed under dataDir
  }
  return null;
}

export async function probeEsp32GccVersion(): Promise<string | null> {
  const paths = getToolchainPaths();
  const espToolsRoot = path.join(paths.dataDir, 'packages', 'esp32', 'tools');
  try {
    const toolDirs = await fs.readdir(espToolsRoot);
    for (const dir of toolDirs) {
      if (!dir.includes('xtensa-esp32') && !dir.includes('xtensa-esp-elf')) continue;
      const versions = await fs.readdir(path.join(espToolsRoot, dir));
      for (const ver of versions) {
        const bin = path.join(espToolsRoot, dir, ver, 'bin', 'xtensa-esp32-elf-gcc');
        if (await isExecutableFile(bin)) {
          const { stdout } = await execFileAsync(bin, ['--version'], { timeout: 4_000 });
          return stdout.split('\n')[0]?.trim() || `xtensa-esp32-elf-gcc ${ver}`;
        }
      }
    }
  } catch {
    // xtensa-esp32-elf-gcc not installed under dataDir
  }
  return null;
}

/**
 * Inspects available RAM, disk space, and tmpfs backing before allowing
 * any heavy embedded toolchain provisioning (prevents RAM-backed container OOM).
 */
export async function probeHostResourceBudget(
  targetPath: string = getToolchainPaths().rootDir
): Promise<HostResourceBudget> {
  const totalRamMiB = Math.round(os.totalmem() / (1024 * 1024));
  const freeRamMiB = Math.round(os.freemem() / (1024 * 1024));

  let availableDiskMiB: number | null = null;
  let tmpFsRamBacked = false;

  try {
    const checkDir = await fs
      .access(targetPath)
      .then(() => targetPath)
      .catch(() => '/');
    const stat = await fs.statfs(checkDir);
    availableDiskMiB = Math.round((stat.bavail * stat.bsize) / (1024 * 1024));
  } catch {
    availableDiskMiB = null;
  }

  try {
    const mounts = await fs.readFile('/proc/mounts', 'utf8');
    for (const line of mounts.split('\n')) {
      const parts = line.split(' ');
      if (parts.length >= 3 && (parts[1] === '/' || parts[1] === '/opt')) {
        if (parts[2] === 'tmpfs' || parts[2] === 'ramfs' || parts[0] === 'none') {
          tmpFsRamBacked = true;
        }
      }
    }
  } catch {
    // Non-Linux or restricted procfs
  }

  return {
    totalRamMiB,
    freeRamMiB,
    availableDiskMiB,
    tmpFsRamBacked,
  };
}

/**
 * Evaluates whether the current host can safely provision the targeted classic ESP32 core
 * (`esp32:esp32@3.1.1`, `xtensa-esp32-elf-gcc` only) without causing container OOM.
 */
export async function evaluateEsp32ProvisioningPolicy(
  overrideBudget?: HostResourceBudget
): Promise<Esp32ProvisioningPolicySummary> {
  const budget = overrideBudget ?? (await probeHostResourceBudget());
  const blockers: string[] = [];

  if (budget.tmpFsRamBacked && budget.totalRamMiB <= 6144) {
    blockers.push(
      `RAM-backed filesystem detected on a ${budget.totalRamMiB} MiB container with no swap; extracting ESP32 packages here risks immediate container OOM.`
    );
  }
  if (budget.freeRamMiB < ESP32_CLASSIC_PROVISIONING_POLICY.minAvailableRamMiB) {
    blockers.push(
      `Available RAM (${budget.freeRamMiB} MiB) is below required ${ESP32_CLASSIC_PROVISIONING_POLICY.minAvailableRamMiB} MiB provisioning budget.`
    );
  }
  if (
    budget.availableDiskMiB !== null &&
    budget.availableDiskMiB < ESP32_CLASSIC_PROVISIONING_POLICY.minAvailableDiskMiB
  ) {
    blockers.push(
      `Available disk (${budget.availableDiskMiB} MiB) is below required ${ESP32_CLASSIC_PROVISIONING_POLICY.minAvailableDiskMiB} MiB provisioning budget.`
    );
  }

  return {
    pinnedCoreVersion: ESP32_CLASSIC_PROVISIONING_POLICY.pinnedCoreVersion,
    targetArchitecture: ESP32_CLASSIC_PROVISIONING_POLICY.targetArchitecture,
    excludedArchitectures: ESP32_CLASSIC_PROVISIONING_POLICY.excludedArchitectures,
    minAvailableRamMiB: ESP32_CLASSIC_PROVISIONING_POLICY.minAvailableRamMiB,
    minAvailableDiskMiB: ESP32_CLASSIC_PROVISIONING_POLICY.minAvailableDiskMiB,
    provisioningEligibleInCurrentHost: blockers.length === 0,
    blockerReason:
      blockers.length > 0
        ? `${blockers.join(' ')} Provision ESP32 in the external Docker worker or CI pipeline via scripts/provision-esp32-classic.sh.`
        : null,
  };
}
