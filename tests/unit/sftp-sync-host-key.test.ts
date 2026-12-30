import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { HostKeyPrompt, HostKeyVerification, KnownHost } from '../../src/shared/types';
import {
  generateEd25519KeyPair,
  startTestServer,
  type TestServer,
} from '../fixtures/ssh-server';

// Vault sync over SFTP must check the server's host key like the terminal does, but the
// background sync can't prompt: only Test Connection may ask, and "Always Accept" there pins
// the key. known_hosts and the IPC layer are faked; the SSH handshake is real.
const fake = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  known: [] as KnownHost[],
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => unknown) =>
      fake.handlers.set(channel, fn),
  },
}));
vi.mock('../../src/main/vault/crud', () => ({
  findKnownHost: async (hostname: string, port: number) =>
    fake.known.filter((k) => k.hostname === hostname && k.port === port),
  upsertKnownHost: async (e: {
    hostname: string;
    port: number;
    key_type: string;
    public_key: string;
  }) => {
    fake.known.push({
      ...e,
      id: `kh-${fake.known.length}`,
      first_seen: '',
      last_seen: '',
      trusted: true,
    });
  },
}));

const { hostKeyPrompter } = await import('../../src/main/ssh/host-key');
const { SFTPSyncBackend } = await import('../../src/main/sync/backends/sftp');
const { HostKeyChangedError } = await import('../../src/main/sync/errors');
const { IPC } = await import('../../src/shared/constants');

let prompts: HostKeyPrompt[] = [];
let answer: HostKeyVerification = 'reject';

hostKeyPrompter.setMainWindow({
  isDestroyed: () => false,
  webContents: {
    send: (channel: string, payload: unknown) => {
      if (channel !== IPC.SSH_HOST_KEY_PROMPT) return;
      const prompt = payload as HostKeyPrompt;
      prompts.push(prompt);
      const a = answer;
      setTimeout(() => fake.handlers.get(IPC.SSH_HOST_KEY_RESPONSE)!(null, prompt.id, a), 10);
    },
  },
} as never);
hostKeyPrompter.registerHandlers();

let server: TestServer;
let remoteDir: string;
let localDir: string;

beforeAll(async () => {
  remoteDir = mkdtempSync(path.join(tmpdir(), 'nexus-sftp-sync-remote-'));
  localDir = mkdtempSync(path.join(tmpdir(), 'nexus-sftp-sync-local-'));
  server = await startTestServer({ root: remoteDir });
});

afterAll(async () => {
  await server.close();
  rmSync(remoteDir, { recursive: true, force: true });
  rmSync(localDir, { recursive: true, force: true });
});

beforeEach(() => {
  prompts = [];
  fake.known.length = 0;
  answer = 'reject';
});

const config = () => ({
  type: 'sftp' as const,
  host: server.host,
  port: server.port,
  username: server.username,
  password: server.password,
});

async function connect(interactive: boolean) {
  const backend = new SFTPSyncBackend();
  await backend.connect(config(), { interactive });
  return backend;
}

describe('SFTP sync backend host-key checks', () => {
  it('a background sync refuses an unknown host without prompting', async () => {
    await expect(connect(false)).rejects.toThrow(/isn't trusted yet.*Test Connection/);
    expect(prompts).toHaveLength(0);
    expect(fake.known).toHaveLength(0);
  });

  it('Test Connection prompts, and "Always Accept" pins the key for background syncs', async () => {
    answer = 'always';
    const tested = await connect(true);
    expect(await tested.testConnection()).toBe(true);
    await tested.disconnect();
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toMatchObject({ hostname: server.host, port: server.port, status: 'new' });
    expect(fake.known).toHaveLength(1);

    // The pinned key now lets a background sync round-trip, with no further prompt.
    answer = 'reject';
    const backend = await connect(false);
    const payload = randomBytes(64 * 1024);
    const source = path.join(localDir, 'vault.db');
    const dest = path.join(localDir, 'vault.back.db');
    writeFileSync(source, payload);
    await backend.upload(source, 'vault.db');
    expect((await backend.getRemoteMetadata('vault.db'))?.size).toBe(payload.length);
    await backend.download('vault.db', dest);
    expect(readFileSync(dest).equals(payload)).toBe(true);
    await backend.disconnect();
    expect(prompts).toHaveLength(1);
  });

  it('a background sync refuses a changed key without prompting', async () => {
    fake.known.push({
      id: 'old',
      hostname: server.host,
      port: server.port,
      key_type: 'ssh-ed25519',
      public_key: generateEd25519KeyPair().public.split(' ')[1],
      first_seen: '',
      last_seen: '',
      trusted: true,
    });
    await expect(connect(false)).rejects.toThrow(/has changed/);
    expect(prompts).toHaveLength(0);
  });

  it('a sync that finishes after a lock uses the host keys read before it (#7447)', async () => {
    answer = 'always';
    await (await connect(true)).disconnect();
    const knownHosts = [...fake.known];
    fake.known.length = 0; // the locked vault can't be asked
    const backend = new SFTPSyncBackend();
    await backend.connect(config(), { knownHosts });
    expect(await backend.testConnection()).toBe(true);
    await backend.disconnect();

    const changed = knownHosts.map((k) => ({
      ...k,
      public_key: generateEd25519KeyPair().public.split(' ')[1],
    }));
    const err = await new SFTPSyncBackend().connect(config(), { knownHosts: changed }).catch((e) => e);
    expect(err).toBeInstanceOf(HostKeyChangedError);
    expect(prompts).toHaveLength(1);
  });

  it('gives up when the server stops answering an upload (#7447)', async () => {
    const slowDir = mkdtempSync(path.join(tmpdir(), 'nexus-sftp-sync-slow-'));
    const slow = await startTestServer({ root: slowDir, writeDelayMs: 60_000 });
    try {
      answer = 'always';
      const backend = new SFTPSyncBackend(300);
      const to = { ...config(), host: slow.host, port: slow.port, username: slow.username, password: slow.password };
      await backend.connect(to, { interactive: true });
      const source = path.join(localDir, 'stalled.db');
      writeFileSync(source, randomBytes(1024));
      await expect(backend.upload(source, 'stalled.db')).rejects.toThrow(/stopped answering while uploading/);
      await backend.disconnect();
      await expect.poll(() => slow.openConnections()).toBe(0);
    } finally {
      await slow.close();
      rmSync(slowDir, { recursive: true, force: true });
    }
  });

  it('Test Connection fails when the user rejects the key', async () => {
    await expect(connect(true)).rejects.toThrow(/was not accepted/);
    expect(prompts).toHaveLength(1);
    expect(fake.known).toHaveLength(0);
  });
});

describe('SFTP sync backend Remote Path (#2582)', () => {
  // Trust the test server's key the way a user would, then sync in the background.
  async function connectTo(remotePath: string) {
    answer = 'always';
    const tested = await connect(true);
    await tested.disconnect();
    const backend = new SFTPSyncBackend();
    await backend.connect({ ...config(), remotePath });
    return backend;
  }

  it('keeps the vault in the configured folder, creating it if needed', async () => {
    const backend = await connectTo('/backups/nexus/');
    try {
      const payload = randomBytes(32 * 1024);
      const source = path.join(localDir, 'dir.db');
      writeFileSync(source, payload);
      await backend.upload(source, 'dir.db');
      expect(readFileSync(path.join(remoteDir, 'backups/nexus/dir.db')).equals(payload)).toBe(true);
      expect(existsSync(path.join(remoteDir, 'dir.db'))).toBe(false);

      expect((await backend.getRemoteMetadata('dir.db'))?.size).toBe(payload.length);
      const dest = path.join(localDir, 'dir.back.db');
      await backend.download('dir.db', dest);
      expect(readFileSync(dest).equals(payload)).toBe(true);
    } finally {
      await backend.disconnect();
    }
  });

  it('reads a vault synced to the home directory before, then pushes to the folder', async () => {
    const legacy = randomBytes(1024);
    writeFileSync(path.join(remoteDir, 'legacy.db'), legacy);
    const backend = await connectTo('moved');
    try {
      expect((await backend.getRemoteMetadata('legacy.db'))?.size).toBe(legacy.length);
      const dest = path.join(localDir, 'legacy.back.db');
      await backend.download('legacy.db', dest);
      expect(readFileSync(dest).equals(legacy)).toBe(true);

      const payload = randomBytes(2048);
      const source = path.join(localDir, 'legacy.db');
      writeFileSync(source, payload);
      await backend.upload(source, 'legacy.db');
      expect(readFileSync(path.join(remoteDir, 'moved/legacy.db')).equals(payload)).toBe(true);
      expect((await backend.getRemoteMetadata('legacy.db'))?.size).toBe(payload.length);
      // The old copy is left alone (no data is deleted).
      expect(readFileSync(path.join(remoteDir, 'legacy.db')).equals(legacy)).toBe(true);
    } finally {
      await backend.disconnect();
    }
  });

  it('reports a missing vault as null when neither location has it', async () => {
    const backend = await connectTo('/nowhere/yet');
    try {
      expect(await backend.getRemoteMetadata('missing.db')).toBeNull();
    } finally {
      await backend.disconnect();
    }
  });
});
