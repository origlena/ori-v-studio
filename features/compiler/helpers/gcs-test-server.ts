import http from 'node:http';
import crypto from 'node:crypto';

interface GcsStoredObject {
  body: Buffer;
  contentType: string;
  metadata: Record<string, string>;
  updated: Date;
}

/**
 * Lightweight local HTTP GCS JSON API & OAuth token server for testing
 * `CloudObjectArtifactStorage` in `ORIV_ARTIFACT_CLOUD_PROVIDER=gcs` mode.
 */
export class GcsTestServer {
  private server: http.Server | null = null;
  readonly objects = new Map<string, GcsStoredObject>();
  listMaxResults = 1000;
  failConnectivity = false;
  port = 0;

  get endpoint(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  get tokenUrl(): string {
    return `${this.endpoint}/oauth2/v4/token`;
  }

  async start(): Promise<number> {
    this.server = http.createServer((req, res) => {
      const url = new URL(req.url || '/', this.endpoint);
      const method = req.method || 'GET';

      if (method === 'POST' && url.pathname === '/oauth2/v4/token') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: 'gcs-test-access-token',
            expires_in: 3600,
            token_type: 'Bearer',
          })
        );
        return;
      }

      if (this.failConnectivity) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 503, message: 'Service Unavailable' } }));
        return;
      }

      const auth = req.headers.authorization || '';
      if (auth !== 'Bearer gcs-test-access-token') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 401, message: 'Unauthorized' } }));
        return;
      }

      // Upload: POST /upload/storage/v1/b/<bucket>/o?uploadType=media|multipart
      const uploadMatch = url.pathname.match(/^\/upload\/storage\/v1\/b\/([^/]+)\/o$/);
      if (method === 'POST' && uploadMatch) {
        const bucket = decodeURIComponent(uploadMatch[1]);
        const uploadType = url.searchParams.get('uploadType') || 'media';
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const raw = Buffer.concat(chunks);
          if (uploadType === 'media') {
            const name = url.searchParams.get('name');
            if (!name) {
              res.writeHead(400);
              res.end('Missing object name query parameter');
              return;
            }
            const metadata: Record<string, string> = {};
            for (const [hk, hv] of Object.entries(req.headers)) {
              if (hk.startsWith('x-goog-meta-') && typeof hv === 'string') {
                metadata[hk.slice('x-goog-meta-'.length)] = hv;
              }
            }
            const fullKey = `${bucket}/${name}`;
            const sha256 = crypto.createHash('sha256').update(raw).digest('hex');
            const ct = String(req.headers['content-type'] || 'application/octet-stream');
            this.objects.set(fullKey, {
              body: raw,
              contentType: ct,
              metadata,
              updated: new Date(),
            });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                name,
                size: String(raw.length),
                contentType: ct,
                updated: new Date().toISOString(),
                md5Hash: sha256,
                metadata,
              })
            );
            return;
          }

          const contentTypeHeader = String(req.headers['content-type'] || '');
          const boundaryMatch = contentTypeHeader.match(/boundary=([^\s;]+)/);
          if (!boundaryMatch) {
            res.writeHead(400);
            res.end('Missing multipart boundary');
            return;
          }
          const boundary = boundaryMatch[1];
          const delim = `--${boundary}`;
          const text = raw.toString('latin1');
          const parts = text.split(delim).slice(1, -1);
          if (parts.length < 2) {
            res.writeHead(400);
            res.end('Expected 2 multipart parts');
            return;
          }

          const parsePart = (partLatin1: string): { headers: string; body: Buffer } => {
            const sepIdx = partLatin1.indexOf('\r\n\r\n');
            const trimmed = partLatin1.slice(0, partLatin1.endsWith('\r\n') ? -2 : partLatin1.length);
            if (sepIdx === -1) return { headers: '', body: Buffer.alloc(0) };
            return {
              headers: trimmed.slice(0, sepIdx),
              body: Buffer.from(trimmed.slice(sepIdx + 4), 'latin1'),
            };
          };

          const metaPart = parsePart(parts[0]);
          const dataPart = parsePart(parts[1]);
          const metaJson = JSON.parse(metaPart.body.toString('utf8')) as {
            name: string;
            contentType?: string;
            metadata?: Record<string, string>;
          };

          const fullKey = `${bucket}/${metaJson.name}`;
          const sha256 = crypto.createHash('sha256').update(dataPart.body).digest('hex');
          this.objects.set(fullKey, {
            body: dataPart.body,
            contentType: metaJson.contentType || 'application/octet-stream',
            metadata: metaJson.metadata || {},
            updated: new Date(),
          });

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              name: metaJson.name,
              size: String(dataPart.body.length),
              contentType: metaJson.contentType || 'application/octet-stream',
              updated: new Date().toISOString(),
              md5Hash: sha256,
              metadata: metaJson.metadata || {},
            })
          );
        });
        return;
      }

      // Bucket metadata probe: GET /storage/v1/b/<bucket>
      const bucketMatch = url.pathname.match(/^\/storage\/v1\/b\/([^/]+)$/);
      if (method === 'GET' && bucketMatch) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: decodeURIComponent(bucketMatch[1]), kind: 'storage#bucket' }));
        return;
      }

      // List objects: GET /storage/v1/b/<bucket>/o
      const listMatch = url.pathname.match(/^\/storage\/v1\/b\/([^/]+)\/o$/);
      if (method === 'GET' && listMatch) {
        const bucket = decodeURIComponent(listMatch[1]);
        const prefix = url.searchParams.get('prefix') || '';
        const token = url.searchParams.get('pageToken');
        const offset = token ? Math.max(0, Number.parseInt(token, 10) || 0) : 0;
        const matched: Array<[string, GcsStoredObject]> = [];
        for (const [k, obj] of this.objects.entries()) {
          if (k.startsWith(`${bucket}/${prefix}`)) {
            matched.push([k.slice(bucket.length + 1), obj]);
          }
        }
        matched.sort((a, b) => a[0].localeCompare(b[0]));
        const slice = matched.slice(offset, offset + this.listMaxResults);
        const nextOffset = offset + slice.length;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            items: slice.map(([name, obj]) => ({
              name,
              size: String(obj.body.length),
              contentType: obj.contentType,
              updated: obj.updated.toISOString(),
              metadata: obj.metadata,
            })),
            ...(nextOffset < matched.length ? { nextPageToken: String(nextOffset) } : {}),
          })
        );
        return;
      }

      // Object get / metadata / delete: /storage/v1/b/<bucket>/o/<encodedName>
      const objMatch = url.pathname.match(/^\/storage\/v1\/b\/([^/]+)\/o\/(.+)$/);
      if (objMatch) {
        const bucket = decodeURIComponent(objMatch[1]);
        const name = decodeURIComponent(objMatch[2]);
        const fullKey = `${bucket}/${name}`;

        if (method === 'GET') {
          const obj = this.objects.get(fullKey);
          if (!obj) {
            res.writeHead(404);
            res.end(JSON.stringify({ error: { code: 404, message: 'Not Found' } }));
            return;
          }
          if (url.searchParams.get('alt') === 'media') {
            res.writeHead(200, {
              'Content-Type': obj.contentType,
              'Content-Length': String(obj.body.length),
            });
            res.end(obj.body);
          } else {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                name,
                size: String(obj.body.length),
                contentType: obj.contentType,
                updated: obj.updated.toISOString(),
                metadata: obj.metadata,
              })
            );
          }
          return;
        }

        if (method === 'DELETE') {
          if (!this.objects.delete(fullKey)) {
            res.writeHead(404);
            res.end();
            return;
          }
          res.writeHead(204);
          res.end();
          return;
        }
      }

      res.writeHead(405);
      res.end();
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(0, '127.0.0.1', () => {
        const addr = this.server!.address();
        if (addr && typeof addr === 'object') {
          this.port = addr.port;
        }
        resolve();
      });
    });
    return this.port;
  }

  async stop(): Promise<void> {
    if (this.server) {
      this.server.closeAllConnections?.();
      await new Promise<void>((resolve) => this.server!.close(() => resolve()));
      this.server = null;
    }
    this.objects.clear();
  }
}
