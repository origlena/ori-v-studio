import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
// @ts-ignore - pure Node ESM companion module
import { createLocalRuntimeServer } from '../../runtime/ori-v-local-runtime/server.mjs';
// @ts-ignore - pure Node ESM companion module
import { sanitizePathAndSecrets, validateSafeRelativePath } from '../../runtime/ori-v-local-runtime/security.mjs';
// @ts-ignore - pure Node ESM companion module
import { detectLocalToolchains } from '../../runtime/ori-v-local-runtime/toolchain-detector.mjs';

const ALLOWED_ORIGIN = 'http://localhost:3000';

test('Local Runtime security boundary blocks traversal paths and scrubs secrets/home dirs', () => {
  assert.equal(validateSafeRelativePath('sketch.ino'), true);
  assert.equal(validateSafeRelativePath('src/driver.cpp'), true);
  assert.equal(validateSafeRelativePath('../etc/passwd'), false);
  assert.equal(validateSafeRelativePath('src\\evil.cpp'), false);
  assert.equal(validateSafeRelativePath('/absolute/sketch.ino'), false);
  assert.equal(validateSafeRelativePath('script.sh'), false);

  const scrubbed = sanitizePathAndSecrets(
    '/home/alice/projects/demo/sketch.ino Bearer secretToken1234567890 AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz'
  );
  assert.equal(scrubbed.includes('alice'), false);
  assert.equal(scrubbed.includes('secretToken1234567890'), false);
  assert.equal(scrubbed.includes('AIzaSy'), false);
});

test('Local Runtime enforces loopback binding, strict Origin allowlist, pairing code auth, rate limiting & revocation', async () => {
  const mockExec = async (cmd: string, args: string[]) => {
    if (cmd === 'arduino-cli' && args[0] === 'version') {
      return { stdout: 'arduino-cli  Version: 1.1.1 Commit: abc\n', stderr: '' };
    }
    if (cmd === 'arduino-cli' && args[0] === 'core' && args[1] === 'list') {
      return {
        stdout: JSON.stringify({
          platforms: [
            {
              id: 'arduino:avr',
              installed_version: '1.8.8',
              latest_version: '1.8.8',
              name: 'Arduino AVR Boards',
            },
          ],
        }),
        stderr: '',
      };
    }
    if (cmd === 'arduino-cli' && args[0] === 'lib' && args[1] === 'list') {
      return {
        stdout: JSON.stringify({
          installed_libraries: [{ library: { name: 'Servo', version: '1.3.0' } }],
        }),
        stderr: '',
      };
    }
    if (cmd === 'arduino-cli' && args[0] === 'compile') {
      const outIdx = args.indexOf('--output-dir');
      const outDir = args[outIdx + 1];
      await fs.writeFile(
        path.join(outDir, 'sketch.ino.hex'),
        ':100000000C945C000C946E000C946E000C946E00CA\n:00000001FF\n',
        'utf8'
      );
      return {
        stdout:
          'Sketch uses 924 bytes (2%) of program storage space. Maximum is 32256 bytes.\nGlobal variables use 9 bytes (0%) of dynamic memory, leaving 2039 bytes for local variables. Maximum is 2048 bytes.\n',
        stderr: '',
      };
    }
    throw new Error(`Unexpected command: ${cmd} ${args.join(' ')}`);
  };

  const runtime = createLocalRuntimeServer({
    port: 0,
    host: '127.0.0.1',
    initialPairingCode: '654321',
    execRunner: mockExec,
    quiet: true,
  });
  const addr = await runtime.start(0, '127.0.0.1');
  const baseUrl = `http://${addr.host}:${addr.port}`;

  try {
    // 1. Health check works from allowlisted origin
    const healthRes = await fetch(`${baseUrl}/v1/health`, {
      headers: { Origin: ALLOWED_ORIGIN },
    });
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as {
      ok: boolean;
      bindAddress: string;
      arduinoCliFound: boolean;
      arduinoCliVersion: string;
    };
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.bindAddress, '127.0.0.1');
    assert.equal(healthJson.arduinoCliFound, true);
    assert.equal(healthJson.arduinoCliVersion, '1.1.1');

    // 2. Disallowed browser Origin is blocked with 403
    const evilOriginRes = await fetch(`${baseUrl}/v1/detect`, {
      headers: { Origin: 'https://evil-attacker.example' },
    });
    assert.equal(evilOriginRes.status, 403);

    // 3. Unauthenticated /v1/detect & /v1/compile rejected 401
    const unauthDetect = await fetch(`${baseUrl}/v1/detect`, {
      headers: { Origin: ALLOWED_ORIGIN },
    });
    assert.equal(unauthDetect.status, 401);

    // 4. Wrong pairing code rejected 401 and rate-limited at 5 failures
    for (let i = 0; i < 5; i++) {
      const badPair = await fetch(`${baseUrl}/v1/pair`, {
        method: 'POST',
        headers: { Origin: ALLOWED_ORIGIN, 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: '000000' }),
      });
      assert.equal(badPair.status, 401);
    }
    const rateLimited = await fetch(`${baseUrl}/v1/pair`, {
      method: 'POST',
      headers: { Origin: ALLOWED_ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: '654321' }),
    });
    assert.equal(rateLimited.status, 429);

    // 5. Challenge refreshes code and resets attempts -> valid pairing returns token
    const chalRes = await fetch(`${baseUrl}/v1/pair/challenge`, {
      method: 'POST',
      headers: { Origin: ALLOWED_ORIGIN, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(chalRes.status, 200);
    const refreshedCode = runtime.getPairingCode();

    const pairRes = await fetch(`${baseUrl}/v1/pair`, {
      method: 'POST',
      headers: { Origin: ALLOWED_ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: refreshedCode }),
    });
    assert.equal(pairRes.status, 200);
    const pairJson = (await pairRes.json()) as { ok: boolean; token: string };
    assert.equal(pairJson.ok, true);
    assert.ok(pairJson.token.length >= 32);

    // 6. Authenticated /v1/detect parses cores & libraries
    const detectRes = await fetch(`${baseUrl}/v1/detect`, {
      headers: {
        Origin: ALLOWED_ORIGIN,
        Authorization: `Bearer ${pairJson.token}`,
      },
    });
    assert.equal(detectRes.status, 200);
    const detectJson = (await detectRes.json()) as {
      detection: { cores: Array<{ id: string }>; libraries: Array<{ name: string }> };
    };
    assert.equal(detectJson.detection.cores[0].id, 'arduino:avr');
    assert.equal(detectJson.detection.libraries[0].name, 'Servo');

    // 7. Authenticated /v1/compile rejects disallowed FQBN and traversal, succeeds on valid sketch
    const badFqbnRes = await fetch(`${baseUrl}/v1/compile`, {
      method: 'POST',
      headers: {
        Origin: ALLOWED_ORIGIN,
        Authorization: `Bearer ${pairJson.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        fqbn: 'arduino:avr:uno;rm -rf /',
        files: [{ path: 'sketch.ino', content: 'void setup(){} void loop(){}' }],
      }),
    });
    assert.equal(badFqbnRes.status, 400);

    const compileRes = await fetch(`${baseUrl}/v1/compile`, {
      method: 'POST',
      headers: {
        Origin: ALLOWED_ORIGIN,
        Authorization: `Bearer ${pairJson.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        fqbn: 'arduino:avr:uno',
        mainFile: 'sketch.ino',
        files: [{ path: 'sketch.ino', content: 'void setup(){} void loop(){}' }],
      }),
    });
    assert.equal(compileRes.status, 200);
    const compileJson = (await compileRes.json()) as {
      ok: boolean;
      primaryHexText: string;
      memoryUsage: { flashBytes: number; ramBytes: number };
      artifacts: Array<{ sha256: string; extension: string }>;
    };
    assert.equal(compileJson.ok, true);
    assert.ok(compileJson.primaryHexText.includes(':00000001FF'));
    assert.equal(compileJson.memoryUsage.flashBytes, 924);
    assert.equal(compileJson.artifacts[0].sha256.length, 64);

    // 8. Disconnect revokes token immediately
    await fetch(`${baseUrl}/v1/disconnect`, {
      method: 'POST',
      headers: {
        Origin: ALLOWED_ORIGIN,
        Authorization: `Bearer ${pairJson.token}`,
      },
    });
    const postDisconnectRes = await fetch(`${baseUrl}/v1/detect`, {
      headers: {
        Origin: ALLOWED_ORIGIN,
        Authorization: `Bearer ${pairJson.token}`,
      },
    });
    assert.equal(postDisconnectRes.status, 401);
  } finally {
    await runtime.stop();
  }
});

test('Toolchain detector handles missing arduino-cli cleanly without throwing', async () => {
  const missingExec = async () => {
    const err = new Error('spawn arduino-cli ENOENT') as Error & { code?: string };
    err.code = 'ENOENT';
    throw err;
  };
  const res = await detectLocalToolchains(missingExec);
  assert.equal(res.arduinoCli.installed, false);
  assert.equal(res.cores.length, 0);
  assert.ok(res.notes.length > 0);
});
