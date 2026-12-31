import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  startRendererServer,
  type Listen,
  type RendererServer,
} from '../../src/main/security/renderer-server';

const root = mkdtempSync(path.join(tmpdir(), 'nexus-renderer-'));
beforeAll(() => writeFileSync(path.join(root, 'index.html'), '<p>ours</p>'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let running: RendererServer | undefined;
afterEach(() => {
  running?.close();
  running = undefined;
});

function get(host: string, port: number, urlPath = '/') {
  return new Promise<{ status?: number; body: string; headers: Record<string, string[]> }>(
    (resolve, reject) => {
      http
        .get({ host, port, path: urlPath, agent: false }, (res) => {
          let body = '';
          res.on('data', (chunk) => (body += chunk));
          res.on('end', () =>
            resolve({
              status: res.statusCode,
              body,
              headers: res.headersDistinct as Record<string, string[]>,
            })
          );
        })
        .on('error', reject);
    }
  );
}

const listenFor = (server: http.Server, port: number, host: string) =>
  new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve((server.address() as AddressInfo).port));
  });
const bindError = (code: string) => Object.assign(new Error(code), { code });

describe('renderer server (#7504)', () => {
  it('serves the page on every address it says it has, with its own header', async () => {
    running = await startRendererServer(root);
    const port = Number(new URL(running.origin).port);
    expect(running.origin).toBe(`http://localhost:${port}`);
    expect(running.addresses).toContain('127.0.0.1');
    for (const address of running.addresses) {
      const res = await get(address, port);
      expect(res).toMatchObject({ status: 200, body: '<p>ours</p>' });
      expect(running.isOwnResponse(res.headers)).toBe(true);
    }
    const missing = await get('127.0.0.1', port, '/nope.js');
    expect(missing.status).toBe(404);
    expect(running.isOwnResponse(missing.headers)).toBe(true);
  });

  it("doesn't take another server's response for its own", async () => {
    running = await startRendererServer(root);
    const other = await startRendererServer(root);
    const res = await get('127.0.0.1', Number(new URL(other.origin).port));
    other.close();
    expect(other.isOwnResponse(res.headers)).toBe(true);
    expect(running.isOwnResponse(res.headers)).toBe(false);
    expect(running.isOwnResponse({ 'X-Nexus-Server': ['guess'] })).toBe(false);
    expect(running.isOwnResponse({})).toBe(false);
    expect(running.isOwnResponse(undefined)).toBe(false);
  });

  it('takes another port when its port is in use on ::1', async () => {
    const asked: Array<[string, number]> = [];
    let refusals = 2;
    const listen: Listen = async (server, port, host) => {
      asked.push([host, port]);
      if (host === '127.0.0.1') return listenFor(server, port, host);
      if (refusals-- > 0) throw bindError('EADDRINUSE');
      return port;
    };
    running = await startRendererServer(root, listen);
    expect(running.addresses).toEqual(['127.0.0.1', '::1']);
    const v6Ports = asked.filter(([host]) => host === '::1').map(([, port]) => port);
    expect(v6Ports).toHaveLength(3);
    expect(running.origin).toBe(`http://localhost:${v6Ports[2]}`);
    await expect(get('127.0.0.1', v6Ports[2])).resolves.toMatchObject({ status: 200 });
  });

  it('gives up when no port is free on both, and works without IPv6', async () => {
    const refuse =
      (code: string): Listen =>
      async (server, port, host) => {
        if (host === '::1') throw bindError(code);
        return listenFor(server, port, host);
      };
    await expect(startRendererServer(root, refuse('EADDRINUSE'))).rejects.toThrow('EADDRINUSE');
    running = await startRendererServer(root, refuse('EADDRNOTAVAIL'));
    expect(running.addresses).toEqual(['127.0.0.1']);
  });
});
