import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import net from 'node:net';
import { existsSync, linkSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { FTPSyncBackend } from '../../src/main/sync/backends/ftp';
import { FilesystemSyncBackend } from '../../src/main/sync/backends/filesystem';
import { S3SyncBackend } from '../../src/main/sync/backends/s3';
import { startFtpTestServer, type FtpTestServer } from '../fixtures/ftp-server';
import { startS3TestServer, type S3TestServer } from '../fixtures/s3-server';

// Round trips through the real client libraries (basic-ftp, @aws-sdk/client-s3) against
// local throwaway servers, so dependency upgrades can't silently break vault sync.

let localDir: string;
let source: string;
let payload: Buffer;

beforeAll(() => {
  localDir = mkdtempSync(path.join(tmpdir(), 'nexus-sync-local-'));
  payload = randomBytes(256 * 1024);
  source = path.join(localDir, 'vault.db');
  writeFileSync(source, payload);
});

afterAll(() => rmSync(localDir, { recursive: true, force: true }));

describe('a server that accepts the connection and then says nothing (#7447)', () => {
  it('ends an S3 upload with an error', async () => {
    const sockets = new Set<net.Socket>();
    const silent = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.resume();
    });
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
    const backend = new S3SyncBackend(300);
    try {
      await backend.connect({
        type: 's3',
        bucket: 'b',
        endpoint: `http://127.0.0.1:${(silent.address() as net.AddressInfo).port}`,
        accessKeyId: 'test',
        secretAccessKey: 'test',
      });
      await expect(backend.upload(source, 'vault.db')).rejects.toThrow(/S3 upload failed/);
    } finally {
      await backend.disconnect();
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => silent.close(resolve));
    }
  });
});

describe('folder sync backend (#7511)', () => {
  it('replaces the target instead of writing into it, and leaves nothing behind', async () => {
    const remoteDir = mkdtempSync(path.join(tmpdir(), 'nexus-sync-folder-'));
    const elsewhere = path.join(localDir, 'elsewhere.txt');
    writeFileSync(elsewhere, 'not a vault');
    // The target's name is a link to another file.
    linkSync(elsewhere, path.join(remoteDir, 'vault.db'));
    const backend = new FilesystemSyncBackend();
    try {
      await backend.connect({ type: 'filesystem', directoryPath: remoteDir });
      expect(await backend.testConnection()).toBe(true);
      await backend.upload(source, 'vault.db');
      expect(readFileSync(path.join(remoteDir, 'vault.db')).equals(payload)).toBe(true);
      expect(readFileSync(elsewhere, 'utf8')).toBe('not a vault');
      await expect(backend.upload(path.join(localDir, 'missing.db'), 'vault.db')).rejects.toThrow(/upload failed/);
      expect(readdirSync(remoteDir)).toEqual(['vault.db']);
    } finally {
      await backend.disconnect();
      rmSync(remoteDir, { recursive: true, force: true });
    }
  });
});

describe('FTP sync backend', () => {
  let remoteDir: string;
  let server: FtpTestServer;
  const creds = { username: 'nexus', password: 'p4ss-w0rd-secret' };

  beforeAll(async () => {
    remoteDir = mkdtempSync(path.join(tmpdir(), 'nexus-sync-ftp-'));
    server = await startFtpTestServer({ root: remoteDir, ...creds });
  });

  afterAll(async () => {
    await server.close();
    rmSync(remoteDir, { recursive: true, force: true });
  });

  const connect = async (password = creds.password, remotePath?: string) => {
    const backend = new FTPSyncBackend();
    await backend.connect({
      type: 'ftp',
      host: '127.0.0.1',
      port: server.port,
      username: creds.username,
      password,
      remotePath,
      ftpTls: false,
    });
    return backend;
  };

  it('uploads, reads metadata and downloads an identical file', async () => {
    const backend = await connect();
    try {
      expect(await backend.testConnection()).toBe(true);

      await backend.upload(source, 'vault.db');
      expect(readFileSync(path.join(remoteDir, 'vault.db')).equals(payload)).toBe(true);

      const meta = await backend.getRemoteMetadata('vault.db');
      expect(meta?.size).toBe(payload.length);
      expect(meta?.lastModified).toBeInstanceOf(Date);
      expect(Math.abs(meta!.lastModified.getTime() - Date.now())).toBeLessThan(60_000);

      const dest = path.join(localDir, 'from-ftp.db');
      await backend.download('vault.db', dest);
      expect(readFileSync(dest).equals(payload)).toBe(true);
    } finally {
      await backend.disconnect();
    }
  });

  it('reports a missing remote file as null', async () => {
    const backend = await connect();
    try {
      expect(await backend.getRemoteMetadata('nope.db')).toBeNull();
    } finally {
      await backend.disconnect();
    }
  });

  it('keeps the vault in the configured Remote Path, creating the folders', async () => {
    const backend = await connect(creds.password, '/sync/nexus/');
    try {
      await backend.upload(source, 'vault.db');
      expect(readFileSync(path.join(remoteDir, 'sync/nexus/vault.db')).equals(payload)).toBe(true);

      expect((await backend.getRemoteMetadata('vault.db'))?.size).toBe(payload.length);
      const dest = path.join(localDir, 'from-ftp-dir.db');
      await backend.download('vault.db', dest);
      expect(readFileSync(dest).equals(payload)).toBe(true);
    } finally {
      await backend.disconnect();
    }

    // A second connection finds the folder already there.
    const again = await connect(creds.password, '/sync/nexus');
    try {
      await again.upload(source, 'vault.db.salt');
      expect(existsSync(path.join(remoteDir, 'sync/nexus/vault.db.salt'))).toBe(true);
      expect(existsSync(path.join(remoteDir, 'vault.db.salt'))).toBe(false);
    } finally {
      await again.disconnect();
    }
  });

  it('reads a vault synced before Remote Path was honoured, then pushes to the folder', async () => {
    const legacy = randomBytes(1024);
    writeFileSync(path.join(remoteDir, 'old.db'), legacy);
    const backend = await connect(creds.password, 'moved');
    try {
      expect((await backend.getRemoteMetadata('old.db'))?.size).toBe(legacy.length);
      const dest = path.join(localDir, 'old-from-ftp.db');
      await backend.download('old.db', dest);
      expect(readFileSync(dest).equals(legacy)).toBe(true);

      await backend.upload(source, 'old.db');
      expect(readFileSync(path.join(remoteDir, 'moved/old.db')).equals(payload)).toBe(true);
      expect((await backend.getRemoteMetadata('old.db'))?.size).toBe(payload.length);
      await backend.download('old.db', dest);
      expect(readFileSync(dest).equals(payload)).toBe(true);
      // The old copy is left alone (no data is deleted).
      expect(readFileSync(path.join(remoteDir, 'old.db')).equals(legacy)).toBe(true);
    } finally {
      await backend.disconnect();
    }
  });

  it('uses plain FTP when the user chose it', async () => {
    server.commands.length = 0;
    const backend = await connect();
    await backend.disconnect();
    expect(server.commands).not.toContain('AUTH');
    expect(server.commands).toContain('PASS');
  });

  it('sends nothing while the config has no choice between FTPS and plain FTP (#7492)', async () => {
    server.commands.length = 0;
    await expect(
      new FTPSyncBackend().connect({
        type: 'ftp',
        host: '127.0.0.1',
        port: server.port,
        username: creds.username,
        password: creds.password,
      })
    ).rejects.toThrow(/Turn on FTPS, or confirm plain FTP/);
    expect(server.commands).toEqual([]);
  });

  it('with FTPS on, asks for TLS first and never falls back to plain FTP (#5611)', async () => {
    for (const authTls of ['refuse', 'accept'] as const) {
      const tlsDir = mkdtempSync(path.join(tmpdir(), 'nexus-sync-ftps-'));
      const tlsServer = await startFtpTestServer({ root: tlsDir, ...creds, authTls });
      try {
        const err = await new FTPSyncBackend()
          .connect({
            type: 'ftp',
            host: '127.0.0.1',
            port: tlsServer.port,
            username: creds.username,
            password: creds.password,
            ftpTls: true,
          })
          .then(
            () => null,
            (e: Error) => e
          );
        expect(err?.message).toMatch(/FTP connection failed/);
        expect(err?.message).not.toContain(creds.password);
        // AUTH TLS came first, and the login never crossed the wire in the clear.
        expect(tlsServer.commands[0]).toBe('AUTH');
        expect(tlsServer.commands).not.toContain('USER');
        expect(tlsServer.commands).not.toContain('PASS');
      } finally {
        await tlsServer.close();
        rmSync(tlsDir, { recursive: true, force: true });
      }
    }
  });

  it('rejects a wrong password without echoing it in the error', async () => {
    const wrong = 'wrong-password-123';
    const err = await connect(wrong).then(
      () => null,
      (e: Error) => e
    );
    expect(err?.message).toMatch(/FTP connection failed/);
    expect(err?.message).not.toContain(wrong);
  });
});

describe('S3 sync backend', () => {
  let server: S3TestServer;

  beforeAll(async () => {
    server = await startS3TestServer();
  });

  afterAll(() => server.close());

  const connect = async () => {
    const backend = new S3SyncBackend();
    await backend.connect({
      type: 's3',
      endpoint: server.endpoint,
      region: 'us-east-1',
      bucket: 'nexus-test',
      prefix: 'sync/',
      accessKeyId: 'test-access-key',
      secretAccessKey: 'test-secret-key',
    });
    return backend;
  };

  it('uploads, reads metadata and downloads an identical file', async () => {
    const backend = await connect();
    try {
      expect(await backend.testConnection()).toBe(true);

      await backend.upload(source, 'vault.db');
      const stored = server.objects.get('/nexus-test/sync/vault.db');
      expect(stored?.body.equals(payload)).toBe(true);

      const meta = await backend.getRemoteMetadata('vault.db');
      expect(meta?.size).toBe(payload.length);
      expect(meta?.lastModified.getTime()).toBe(stored!.lastModified.getTime());
      expect(meta?.etag).toMatch(/^"[0-9a-f]{32}"$/);

      const dest = path.join(localDir, 'from-s3.db');
      await backend.download('vault.db', dest);
      expect(readFileSync(dest).equals(payload)).toBe(true);
    } finally {
      await backend.disconnect();
    }
  });

  it('needs https, or a confirmed http address, for another computer (#7492)', async () => {
    const config = {
      type: 's3' as const,
      bucket: 'nexus-test',
      endpoint: 'http://minio.example.com:9000',
      accessKeyId: 'test-access-key',
      secretAccessKey: 'test-secret-key',
    };
    const backend = new S3SyncBackend();
    await expect(backend.connect(config)).rejects.toThrow(/Use an https:\/\/ address, or confirm http/);
    expect(await backend.testConnection()).toBe(false);
    // Building the client opens no connection.
    await backend.connect({ ...config, allowHttp: true });
    await backend.connect({ ...config, endpoint: 'https://minio.example.com' });
    await backend.disconnect();
  });

  it('reports a missing object as null', async () => {
    const backend = await connect();
    try {
      expect(await backend.getRemoteMetadata('nope.db')).toBeNull();
    } finally {
      await backend.disconnect();
    }
  });
});
