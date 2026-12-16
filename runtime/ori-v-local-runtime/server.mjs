import http from 'node:http';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import {
  isAllowedOrigin,
  resolveAllowedOrigins,
  sanitizePathAndSecrets,
} from './security.mjs';
import { defaultExecRunner, detectLocalToolchains } from './toolchain-detector.mjs';
import { runLocalFirmwareCompile } from './compiler-runner.mjs';

const DEFAULT_PORT = 41720;
const DEFAULT_HOST = '127.0.0.1';
const MAX_BODY_BYTES = 700 * 1024;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const PAIRING_CODE_TTL_MS = 5 * 60 * 1000;

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('PAYLOAD_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('INVALID_JSON'));
      }
    });
    req.on('error', reject);
  });
}

function generatePairingCode() {
  return String(crypto.randomInt(100_000, 1_000_000));
}

export function createLocalRuntimeServer(options = {}) {
  const allowedOrigins = resolveAllowedOrigins(options.allowedOrigins || []);
  const execRunner = options.execRunner || defaultExecRunner;
  const sessionTtlMs = options.sessionTtlMs ?? SESSION_TTL_MS;

  let activePairingCode = options.initialPairingCode || generatePairingCode();
  let pairingCodeExpiresAt = Date.now() + PAIRING_CODE_TTL_MS;
  let failedPairAttempts = 0;

  // token -> { issuedAt, expiresAt, origin }
  const sessions = new Map();

  const cleanupSessions = () => {
    const now = Date.now();
    for (const [token, session] of sessions.entries()) {
      if (session.expiresAt <= now) {
        sessions.delete(token);
      }
    }
  };

  const applyCors = (req, res, originAllowed) => {
    const origin = req.headers.origin;
    if (origin && originAllowed) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      res.setHeader('Access-Control-Max-Age', '600');
    }
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
  };

  const sendJson = (res, statusCode, payload) => {
    res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload));
  };

  const verifyBearerSession = (req, origin) => {
    cleanupSessions();
    const auth = req.headers.authorization || '';
    const match = auth.match(/^Bearer\s+([a-f0-9]{32,128})$/i);
    if (!match) return null;
    const session = sessions.get(match[1]);
    if (!session) return null;
    if (session.expiresAt <= Date.now()) {
      sessions.delete(match[1]);
      return null;
    }
    if (origin && session.origin !== origin) {
      return null;
    }
    return { token: match[1], session };
  };

  const server = http.createServer(async (req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    const origin = req.headers.origin;
    const originAllowed = isAllowedOrigin(origin, allowedOrigins);

    if (req.method === 'OPTIONS') {
      if (!originAllowed) {
        res.writeHead(403);
        res.end();
        return;
      }
      applyCors(req, res, true);
      res.writeHead(204);
      res.end();
      return;
    }

    // For browser requests (Origin header present), strictly verify origin
    if (origin && !originAllowed) {
      sendJson(res, 403, {
        ok: false,
        code: 'ORIGIN_NOT_ALLOWED',
        error: 'Origin is not in the ORI V Local Runtime allowlist.',
      });
      return;
    }

    applyCors(req, res, originAllowed);

    // Health endpoint can be probed cleanly by browser origin (or direct curl without Origin)
    if (req.method === 'GET' && urlPath === '/v1/health') {
      const detection = await detectLocalToolchains(execRunner);
      const authHeader = req.headers.authorization || '';
      const sessionValid = authHeader ? Boolean(verifyBearerSession(req, origin)) : false;
      sendJson(res, 200, {
        ok: true,
        service: 'ori-v-local-runtime',
        version: '1.0.0',
        bindAddress: options.host || DEFAULT_HOST,
        port: server.address()?.port || options.port || DEFAULT_PORT,
        platform: process.platform,
        arch: process.arch,
        nodeVersion: process.version,
        paired: sessionValid,
        arduinoCliFound: detection.arduinoCli.installed,
        arduinoCliVersion: detection.arduinoCli.version,
      });
      return;
    }

    // All interactive API routes require a verified allowlisted browser Origin
    if (!originAllowed) {
      sendJson(res, 403, {
        ok: false,
        code: 'ORIGIN_REQUIRED',
        error: 'Browser Origin header is required for pairing and execution endpoints.',
      });
      return;
    }

    if (req.method === 'POST' && urlPath === '/v1/pair/challenge') {
      activePairingCode = generatePairingCode();
      pairingCodeExpiresAt = Date.now() + PAIRING_CODE_TTL_MS;
      failedPairAttempts = 0;
      if (!options.quiet) {
        console.log(`\n[ORI V Local Runtime] New Pairing Code: ${activePairingCode} (valid 5 min)`);
      }
      sendJson(res, 200, {
        ok: true,
        message: 'New 6-digit pairing code printed in your Local Runtime terminal.',
        expiresInSeconds: Math.round(PAIRING_CODE_TTL_MS / 1000),
      });
      return;
    }

    if (req.method === 'POST' && urlPath === '/v1/pair') {
      if (failedPairAttempts >= 5) {
        sendJson(res, 429, {
          ok: false,
          code: 'PAIR_RATE_LIMITED',
          error: 'Too many invalid pairing attempts. Request a new pairing code.',
        });
        return;
      }
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        sendJson(res, 400, { ok: false, code: err.message, error: 'Invalid pairing payload.' });
        return;
      }
      const submittedCode = String(body?.code || '').trim();
      if (
        Date.now() > pairingCodeExpiresAt ||
        !submittedCode ||
        submittedCode !== activePairingCode
      ) {
        failedPairAttempts += 1;
        sendJson(res, 401, {
          ok: false,
          code: 'INVALID_PAIRING_CODE',
          error: 'Pairing code is invalid or expired. Check your Local Runtime terminal.',
        });
        return;
      }

      // Single-use pairing code consumed -> rotate immediately
      activePairingCode = generatePairingCode();
      pairingCodeExpiresAt = Date.now() + PAIRING_CODE_TTL_MS;
      failedPairAttempts = 0;

      const token = crypto.randomBytes(32).toString('hex');
      sessions.set(token, {
        issuedAt: Date.now(),
        expiresAt: Date.now() + sessionTtlMs,
        origin,
      });

      sendJson(res, 200, {
        ok: true,
        token,
        expiresInSeconds: Math.round(sessionTtlMs / 1000),
      });
      return;
    }

    if (req.method === 'POST' && urlPath === '/v1/disconnect') {
      const verified = verifyBearerSession(req, origin);
      if (verified) {
        sessions.delete(verified.token);
      }
      sendJson(res, 200, { ok: true, disconnected: true });
      return;
    }

    if (req.method === 'GET' && urlPath === '/v1/detect') {
      const verified = verifyBearerSession(req, origin);
      if (!verified) {
        sendJson(res, 401, {
          ok: false,
          code: 'UNAUTHORIZED',
          error: 'Valid paired session token required.',
        });
        return;
      }
      const detection = await detectLocalToolchains(execRunner);
      sendJson(res, 200, { ok: true, detection });
      return;
    }

    if (req.method === 'POST' && urlPath === '/v1/compile') {
      const verified = verifyBearerSession(req, origin);
      if (!verified) {
        sendJson(res, 401, {
          ok: false,
          code: 'UNAUTHORIZED',
          error: 'Valid paired session token required.',
        });
        return;
      }

      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        sendJson(res, 400, {
          ok: false,
          code: sanitizePathAndSecrets(err.message),
          error: 'Invalid or oversized compile request.',
        });
        return;
      }

      const result = await runLocalFirmwareCompile(body, execRunner);
      if (!result.payload) {
        sendJson(res, result.status || 400, {
          ok: false,
          code: result.failureCode || 'COMPILE_REJECTED',
          error: result.failureReason || 'Compilation request rejected.',
        });
        return;
      }
      sendJson(res, result.status || 200, result.payload);
      return;
    }

    sendJson(res, 404, {
      ok: false,
      code: 'NOT_FOUND',
      error: 'Unknown Local Runtime endpoint.',
    });
  });

  return {
    server,
    getPairingCode: () => activePairingCode,
    sessions,
    start: (port = options.port ?? DEFAULT_PORT, host = options.host ?? DEFAULT_HOST) =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.removeListener('error', reject);
          const addr = server.address();
          resolve({ host, port: typeof addr === 'object' && addr ? addr.port : port });
        });
      }),
    stop: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
      }),
  };
}

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  const port = Number(process.env.ORI_V_RUNTIME_PORT || DEFAULT_PORT);
  const runtime = createLocalRuntimeServer({ port, host: DEFAULT_HOST });
  runtime
    .start(port, DEFAULT_HOST)
    .then(({ host, port: boundPort }) => {
      console.log('=======================================================');
      console.log(' ORI V Local Runtime Companion v1.0.0');
      console.log(` Listening strictly on: http://${host}:${boundPort}`);
      console.log(` Browser Pairing Code:  ${runtime.getPairingCode()}`);
      console.log(' Press Ctrl+C to stop.');
      console.log('=======================================================');
    })
    .catch((err) => {
      console.error('[ORI V Local Runtime] Failed to bind loopback listener:', err.message);
      process.exitCode = 1;
    });
}
