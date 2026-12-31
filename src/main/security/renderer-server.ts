/**
 * The loopback web server the app's own page comes from (#7504). No Electron imports: unit-tested
 * in tests/unit/renderer-server.test.ts.
 *
 * WebAuthn (hardware-key vault unlock) requires the renderer's origin to be HTTPS with a valid
 * certificate, "localhost" over HTTP, or an extension page. Custom protocol schemes, even those
 * marked secure: true, do NOT satisfy Chromium's WebAuthn origin check. So the production renderer
 * is served over HTTP as http://localhost:<port>, and the WebAuthn RP ID is "localhost".
 *
 * "localhost" is both 127.0.0.1 and ::1, so the server takes its port on both. Every response
 * carries a header with a secret made at start-up, which main checks before the page may load.
 */
import { randomBytes, timingSafeEqual } from 'crypto';
import { createReadStream, promises as fsp } from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import path from 'path';
import { isInsideRoot } from './paths';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
};

const PROOF_HEADER = 'x-nexus-server';

const PORT_ATTEMPTS = 10;

type Headers = Record<string, string | string[]>;

export interface RendererServer {
  /** `http://localhost:<port>` */
  origin: string;
  /** The addresses it listens on: both loopbacks, or only 127.0.0.1 without IPv6. */
  addresses: string[];
  /** True when these response headers come from this server. */
  isOwnResponse: (headers: Headers | undefined) => boolean;
  close: () => void;
}

/** Listens and returns the port, or rejects with the bind error. */
function listen(server: http.Server, port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ port, host, ipv6Only: host === '::1' }, () => {
      server.removeListener('error', reject);
      resolve((server.address() as AddressInfo).port);
    });
  });
}

export type Listen = typeof listen;

/** Serves `root` on one port of both loopback addresses. `listenOn` is replaced in tests. */
export async function startRendererServer(
  root: string,
  listenOn: Listen = listen
): Promise<RendererServer> {
  const rendererRoot = path.resolve(root);
  const proof = randomBytes(32).toString('hex');

  const handler: http.RequestListener = async (req, res) => {
    res.setHeader(PROOF_HEADER, proof);
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const requestedPath = decodeURIComponent(
        url.pathname === '/' ? '/index.html' : url.pathname
      );
      const filePath = path.normalize(path.join(rendererRoot, requestedPath));
      if (!isInsideRoot(rendererRoot, filePath)) {
        res.writeHead(403).end('Forbidden');
        return;
      }
      const stat = await fsp.stat(filePath).catch(() => null);
      if (!stat || !stat.isFile()) {
        res.writeHead(404).end('Not Found');
        return;
      }
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream',
        'Content-Length': stat.size,
      });
      createReadStream(filePath).pipe(res);
    } catch {
      res.writeHead(500).end('Internal Server Error');
    }
  };

  const isOwnResponse = (headers: Headers | undefined): boolean => {
    const values = Object.entries(headers ?? {})
      .filter(([name]) => name.toLowerCase() === PROOF_HEADER)
      .flatMap(([, value]) => value);
    if (values.length !== 1) return false;
    const [given, expected] = [Buffer.from(values[0]), Buffer.from(proof)];
    return given.length === expected.length && timingSafeEqual(given, expected);
  };

  for (let attempt = 1; ; attempt++) {
    const v4 = http.createServer(handler);
    const port = await listenOn(v4, 0, '127.0.0.1');
    const v6 = http.createServer(handler);
    const servers = [v4, v6];
    const addresses = ['127.0.0.1', '::1'];
    try {
      await listenOn(v6, port, '::1');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      // In use, or reserved by the system (EACCES on Windows): try a different port.
      if (code === 'EADDRINUSE' || (code === 'EACCES' && attempt < PORT_ATTEMPTS)) {
        v4.close();
        if (attempt >= PORT_ATTEMPTS) throw err;
        continue;
      }
      // Any other error: this computer has no usable IPv6 loopback (EADDRNOTAVAIL, …).
      servers.pop();
      addresses.pop();
    }
    return {
      origin: `http://localhost:${port}`,
      addresses,
      isOwnResponse,
      close: () => servers.forEach((server) => server.close()),
    };
  }
}
