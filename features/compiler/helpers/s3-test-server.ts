import http from 'node:http';
import crypto from 'node:crypto';

interface StoredObject {
  body: Buffer;
  contentType: string;
  metadata: Record<string, string>;
  lastModified: Date;
}

/**
 * Lightweight local HTTP S3-compatible server for real HTTP integration testing
 * of CloudObjectArtifactStorage (SigV4 headers, pre-signed URLs, ListObjectsV2,
 * PutObject/GetObject/HeadObject/DeleteObject, and fault injection).
 */
export class S3TestServer {
  private server: http.Server | null = null;
  readonly objects = new Map<string, StoredObject>();
  failNextPutForFile: string | null = null;
  listMaxKeys = 1000;
  repeatContinuationToken: string | null = null;
  corruptListXml = false;
  port = 0;

  get endpoint(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  async start(): Promise<number> {
    this.server = http.createServer((req, res) => {
      const url = new URL(req.url || '/', this.endpoint);
      const method = req.method || 'GET';

      // Verify either Authorization header or pre-signed query signature
      const authHeader = req.headers.authorization || '';
      const hasSigV4Header = authHeader.startsWith('AWS4-HMAC-SHA256 ');
      const hasPresigned =
        url.searchParams.get('X-Amz-Algorithm') === 'AWS4-HMAC-SHA256' &&
        Boolean(url.searchParams.get('X-Amz-Signature'));

      if (!hasSigV4Header && !hasPresigned) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('AccessDenied');
        return;
      }

      // Path-style: /<bucket>/<key...>
      const parts = url.pathname.replace(/^\/+/, '').split('/');
      const bucket = decodeURIComponent(parts[0] || '');
      const key = parts.slice(1).map(decodeURIComponent).join('/');

      if (!bucket) {
        res.writeHead(400);
        res.end('Missing bucket');
        return;
      }

      if (method === 'HEAD' && !key) {
        res.writeHead(200);
        res.end();
        return;
      }

      if (method === 'GET' && !key && url.searchParams.get('list-type') === '2') {
        if (this.corruptListXml) {
          res.writeHead(200, { 'Content-Type': 'application/xml' });
          res.end('<NotValidListResult><Broken>');
          return;
        }
        if (this.repeatContinuationToken) {
          res.writeHead(200, { 'Content-Type': 'application/xml' });
          res.end(
            `<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>${this.repeatContinuationToken}</NextContinuationToken></ListBucketResult>`
          );
          return;
        }

        const prefix = url.searchParams.get('prefix') || '';
        const token = url.searchParams.get('continuation-token');
        const offset = token ? Math.max(0, Number.parseInt(token, 10) || 0) : 0;
        const matched: Array<[string, StoredObject]> = [];
        for (const [k, obj] of this.objects.entries()) {
          if (k.startsWith(`${bucket}/${prefix}`)) {
            matched.push([k.slice(bucket.length + 1), obj]);
          }
        }
        matched.sort((a, b) => a[0].localeCompare(b[0]));

        const pageSize = Math.max(1, this.listMaxKeys);
        const slice = matched.slice(offset, offset + pageSize);
        const nextOffset = offset + slice.length;
        const isTruncated = nextOffset < matched.length;
        const items = slice.map(
          ([relKey, obj]) =>
            `<Contents><Key>${relKey.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</Key><LastModified>${obj.lastModified.toISOString()}</LastModified><Size>${obj.body.length}</Size></Contents>`
        );
        const nextTag = isTruncated
          ? `<IsTruncated>true</IsTruncated><NextContinuationToken>${nextOffset}</NextContinuationToken>`
          : '<IsTruncated>false</IsTruncated>';
        res.writeHead(200, { 'Content-Type': 'application/xml' });
        res.end(`<ListBucketResult>${nextTag}${items.join('')}</ListBucketResult>`);
        return;
      }

      const fullKey = `${bucket}/${key}`;

      if (method === 'PUT') {
        if (this.failNextPutForFile && key.endsWith(this.failNextPutForFile)) {
          this.failNextPutForFile = null;
          res.writeHead(500);
          res.end('Simulated interrupted upload error');
          return;
        }
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const body = Buffer.concat(chunks);
          const expectedSha = req.headers['x-amz-content-sha256'];
          const actualSha = crypto.createHash('sha256').update(body).digest('hex');
          if (expectedSha && expectedSha !== actualSha) {
            res.writeHead(400);
            res.end('XAmzContentSHA256Mismatch');
            return;
          }
          const metadata: Record<string, string> = {};
          for (const [hk, hv] of Object.entries(req.headers)) {
            if (hk.startsWith('x-amz-meta-') && typeof hv === 'string') {
              metadata[hk] = hv;
            }
          }
          this.objects.set(fullKey, {
            body,
            contentType: String(req.headers['content-type'] || 'application/octet-stream'),
            metadata,
            lastModified: new Date(),
          });
          res.writeHead(200, { ETag: `"${actualSha}"` });
          res.end();
        });
        return;
      }

      if (method === 'HEAD') {
        const obj = this.objects.get(fullKey);
        if (!obj) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, {
          'Content-Length': String(obj.body.length),
          'Content-Type': obj.contentType,
          'Last-Modified': obj.lastModified.toUTCString(),
          ...obj.metadata,
        });
        res.end();
        return;
      }

      if (method === 'GET') {
        const obj = this.objects.get(fullKey);
        if (!obj) {
          res.writeHead(404);
          res.end('NoSuchKey');
          return;
        }
        const disp = url.searchParams.get('response-content-disposition');
        res.writeHead(200, {
          'Content-Length': String(obj.body.length),
          'Content-Type': url.searchParams.get('response-content-type') || obj.contentType,
          ...(disp ? { 'Content-Disposition': disp } : {}),
          ...obj.metadata,
        });
        res.end(obj.body);
        return;
      }

      if (method === 'DELETE') {
        this.objects.delete(fullKey);
        res.writeHead(204);
        res.end();
        return;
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
