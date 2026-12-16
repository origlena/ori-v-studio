import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  ALLOWED_BUILD_FLAGS,
  ALLOWED_FQBN_REGEX,
  sanitizePathAndSecrets,
  validateSafeRelativePath,
} from './security.mjs';
import { defaultExecRunner } from './toolchain-detector.mjs';

const MAX_FILES = 20;
const MAX_SINGLE_FILE_BYTES = 100 * 1024;
const MAX_TOTAL_BYTES = 512 * 1024;

function parseDiagnostics(output, defaultFile) {
  const diagnostics = [];
  const seen = new Set();
  const lines = String(output || '').split(/\r?\n/);
  const gccRegex = /^([^:\s][^:]*):(\d+):(?:(\d+):)?\s*(fatal error|error|warning|note):\s*(.+)$/i;

  for (const rawLine of lines) {
    const cleanLine = sanitizePathAndSecrets(rawLine.trim());
    if (!cleanLine) continue;
    const match = cleanLine.match(gccRegex);
    if (!match) continue;
    const [, rawFile, lineStr, colStr, levelRaw, message] = match;
    const severity = levelRaw.toLowerCase().includes('error')
      ? 'error'
      : levelRaw.toLowerCase() === 'warning'
      ? 'warning'
      : 'info';
    const file = path.basename(rawFile) || defaultFile;
    const line = Math.max(1, Number.parseInt(lineStr, 10) || 1);
    const column = Math.max(1, Number.parseInt(colStr || '1', 10) || 1);
    const dedupe = `${file}:${line}:${column}:${severity}:${message}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    diagnostics.push({
      id: `local-diag-${diagnostics.length + 1}`,
      severity,
      file,
      line,
      column,
      message: message.trim(),
      rawLine: cleanLine,
    });
  }
  return diagnostics;
}

function parseMemoryUsage(output) {
  const text = String(output || '');
  const flashMatch = text.match(
    /Sketch uses\s+(\d+)\s+bytes\s+\((\d+)%\)\s+of program storage space\.\s+Maximum is\s+(\d+)\s+bytes/i
  );
  const ramMatch = text.match(
    /Global variables use\s+(\d+)\s+bytes\s+\((\d+)%\)\s+of dynamic memory.*?Maximum is\s+(\d+)\s+bytes/i
  );
  if (!flashMatch && !ramMatch) return undefined;
  return {
    flashBytes: flashMatch ? Number(flashMatch[1]) : 0,
    flashMaxBytes: flashMatch ? Number(flashMatch[3]) : 32256,
    flashPercent: flashMatch ? Number(flashMatch[2]) : 0,
    ramBytes: ramMatch ? Number(ramMatch[1]) : 0,
    ramMaxBytes: ramMatch ? Number(ramMatch[3]) : 2048,
    ramPercent: ramMatch ? Number(ramMatch[2]) : 0,
  };
}

export async function runLocalFirmwareCompile(request, execRunner = defaultExecRunner) {
  const startedAt = Date.now();
  if (!request || typeof request !== 'object') {
    return {
      ok: false,
      status: 400,
      failureCode: 'INVALID_REQUEST',
      failureReason: 'Malformed compile request body.',
    };
  }

  const fqbn = String(request.fqbn || '').trim();
  if (!ALLOWED_FQBN_REGEX.test(fqbn)) {
    return {
      ok: false,
      status: 400,
      failureCode: 'DISALLOWED_FQBN',
      failureReason: `FQBN "${fqbn}" is not in the verified board allowlist.`,
    };
  }

  const files = Array.isArray(request.files) ? request.files : [];
  if (files.length === 0 || files.length > MAX_FILES) {
    return {
      ok: false,
      status: 400,
      failureCode: 'INVALID_FILE_COUNT',
      failureReason: `Expected between 1 and ${MAX_FILES} source files.`,
    };
  }

  let totalBytes = 0;
  for (const file of files) {
    if (!file || !validateSafeRelativePath(file.path)) {
      return {
        ok: false,
        status: 400,
        failureCode: 'UNSAFE_FILE_PATH',
        failureReason: `Unsafe or unsupported relative path: ${sanitizePathAndSecrets(file?.path || '')}`,
      };
    }
    const content = String(file.content || '');
    const byteLen = Buffer.byteLength(content, 'utf8');
    if (byteLen > MAX_SINGLE_FILE_BYTES) {
      return {
        ok: false,
        status: 400,
        failureCode: 'FILE_TOO_LARGE',
        failureReason: `File "${file.path}" exceeds 100 KB limit.`,
      };
    }
    totalBytes += byteLen;
    if (totalBytes > MAX_TOTAL_BYTES) {
      return {
        ok: false,
        status: 400,
        failureCode: 'WORKSPACE_TOO_LARGE',
        failureReason: 'Total project source size exceeds 512 KB limit.',
      };
    }
  }

  const sanitizedFlags = (Array.isArray(request.buildFlags) ? request.buildFlags : []).filter((f) =>
    ALLOWED_BUILD_FLAGS.has(f)
  );

  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'oriv-local-build-'));
  const sketchDir = path.join(tmpRoot, 'sketch');
  const buildOutDir = path.join(tmpRoot, 'out');
  await fs.mkdir(sketchDir, { recursive: true });
  await fs.mkdir(buildOutDir, { recursive: true });

  try {
    for (const file of files) {
      const target = path.resolve(sketchDir, file.path);
      if (!target.startsWith(sketchDir + path.sep) && target !== sketchDir) {
        return {
          ok: false,
          status: 400,
          failureCode: 'PATH_TRAVERSAL_BLOCKED',
          failureReason: 'Path escapes sandboxed build workspace.',
        };
      }
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, String(file.content), 'utf8');
    }

    // Ensure Arduino sketch entrypoint file exists if user named main file *.cpp
    const mainFileName = path.posix.basename(String(request.mainFile || files[0].path));
    const hasIno = files.some((f) => f.path.toLowerCase().endsWith('.ino'));
    if (!hasIno) {
      await fs.writeFile(
        path.join(sketchDir, 'sketch.ino'),
        `// Auto-generated Arduino sketch bridge for ${mainFileName}\n`,
        'utf8'
      );
    }

    const args = ['compile', '--fqbn', fqbn, '--output-dir', buildOutDir];
    if (request.verbose) {
      args.push('--verbose');
    }
    if (sanitizedFlags.length > 0) {
      args.push('--build-property', `compiler.cpp.extra_flags=${sanitizedFlags.join(' ')}`);
    }
    args.push(sketchDir);

    let combinedOutput = '';
    let compileOk = false;
    let failureCode;
    let failureReason;

    try {
      const res = await execRunner('arduino-cli', args, {
        timeout: 90_000,
        maxBuffer: 4 * 1024 * 1024,
      });
      combinedOutput = `${res.stdout || ''}\n${res.stderr || ''}`;
      compileOk = true;
    } catch (err) {
      combinedOutput = `${err?.stdout || ''}\n${err?.stderr || ''}\n${err?.message || ''}`;
      compileOk = false;
      failureCode = err?.code === 'ENOENT' ? 'TOOLCHAIN_UNAVAILABLE' : 'COMPILATION_FAILED';
      failureReason =
        err?.code === 'ENOENT'
          ? 'arduino-cli was not found on your system PATH.'
          : 'Firmware compilation returned errors. Inspect diagnostics below.';
    }

    const diagnostics = parseDiagnostics(combinedOutput, mainFileName);
    const memoryUsage = parseMemoryUsage(combinedOutput);
    const logs = combinedOutput
      .split(/\r?\n/)
      .map((l) => sanitizePathAndSecrets(l))
      .filter(Boolean)
      .slice(-250);

    const artifacts = [];
    let primaryHexText;

    if (compileOk) {
      const entries = await fs.readdir(buildOutDir).catch(() => []);
      for (const name of entries) {
        const ext = path.extname(name).toLowerCase();
        if (!['.hex', '.bin', '.elf', '.map'].includes(ext)) continue;
        const buf = await fs.readFile(path.join(buildOutDir, name));
        const sha256 = createHash('sha256').update(buf).digest('hex');
        const isPrimary = ext === '.hex' || (ext === '.bin' && !entries.some((e) => e.endsWith('.hex')));
        const descriptor = {
          fileName: name,
          extension: ext,
          sizeBytes: buf.length,
          sha256,
          isPrimary,
          validated: true,
        };
        if (ext === '.hex') {
          const hexText = buf.toString('utf8');
          descriptor.hexText = hexText;
          if (!primaryHexText) primaryHexText = hexText;
        }
        artifacts.push(descriptor);
      }
    }

    return {
      ok: compileOk,
      status: compileOk ? 200 : failureCode === 'TOOLCHAIN_UNAVAILABLE' ? 503 : 422,
      payload: {
        ok: compileOk,
        durationMs: Date.now() - startedAt,
        fqbn,
        toolchainVersion: `local-runtime:arduino-cli (${fqbn})`,
        errorCount: diagnostics.filter((d) => d.severity === 'error').length,
        warningCount: diagnostics.filter((d) => d.severity === 'warning').length,
        diagnostics,
        memoryUsage,
        artifacts,
        primaryHexText,
        logs,
        failureCode,
        failureReason,
      },
    };
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
}
