import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { sanitizePathAndSecrets } from './security.mjs';

const execFileAsync = promisify(execFile);

export async function defaultExecRunner(binary, args, options = {}) {
  return execFileAsync(binary, args, {
    shell: false,
    timeout: options.timeout ?? 10_000,
    maxBuffer: options.maxBuffer ?? 1024 * 1024,
    windowsHide: true,
  });
}

export async function detectLocalToolchains(execRunner = defaultExecRunner) {
  const detectedAt = new Date().toISOString();
  const notes = [];
  const binaryName = 'arduino-cli';

  let cliInstalled = false;
  let cliVersion = null;
  let cores = [];
  let libraries = [];

  try {
    const { stdout } = await execRunner(binaryName, ['version', '--format', 'json'], {
      timeout: 6000,
    });
    const parsed = JSON.parse(stdout || '{}');
    cliInstalled = true;
    cliVersion = parsed.VersionString || parsed.version || null;
  } catch (err) {
    try {
      const { stdout } = await execRunner(binaryName, ['version'], { timeout: 6000 });
      const match = String(stdout).match(/Version:\s*([0-9]+\.[0-9]+\.[0-9]+)/i);
      cliInstalled = true;
      cliVersion = match ? match[1] : 'detected';
    } catch {
      const msg = sanitizePathAndSecrets(err?.message || 'arduino-cli not found on PATH');
      notes.push(`arduino-cli probe: ${msg}`);
    }
  }

  if (cliInstalled) {
    try {
      const { stdout } = await execRunner(binaryName, ['core', 'list', '--format', 'json'], {
        timeout: 10_000,
      });
      const parsed = JSON.parse(stdout || '{}');
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed.platforms)
        ? parsed.platforms
        : [];
      cores = list
        .filter((c) => c && typeof c.id === 'string')
        .map((c) => ({
          id: c.id,
          installedVersion: String(c.installed_version || c.installed || '0.0.0'),
          latestVersion: c.latest_version ? String(c.latest_version) : undefined,
          name: String(c.name || c.id),
        }));
    } catch (err) {
      notes.push(`core list probe failed: ${sanitizePathAndSecrets(err?.message)}`);
    }

    try {
      const { stdout } = await execRunner(binaryName, ['lib', 'list', '--format', 'json'], {
        timeout: 10_000,
      });
      const parsed = JSON.parse(stdout || '{}');
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed.installed_libraries)
        ? parsed.installed_libraries
        : [];
      libraries = list
        .map((entry) => entry?.library || entry)
        .filter((lib) => lib && typeof lib.name === 'string')
        .map((lib) => ({
          name: String(lib.name),
          version: String(lib.version || '0.0.0'),
        }));
    } catch (err) {
      notes.push(`library list probe failed: ${sanitizePathAndSecrets(err?.message)}`);
    }
  }

  return {
    detectedAt,
    platform: process.platform,
    arch: process.arch,
    arduinoCli: {
      installed: cliInstalled,
      version: cliVersion,
      binaryName: cliInstalled ? binaryName : null,
    },
    cores,
    libraries,
    notes,
  };
}
