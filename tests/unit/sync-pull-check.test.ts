import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  pullRefusal,
  type SyncVault,
  type VaultFileInfo,
} from '../../src/main/sync/pull-check';
import type { SyncRecord } from '../../src/main/sync/sync-record';
import type { SyncHistoryEvent } from '../../src/shared/types';
import { NO_PASSWORD_PULL, sameRemoteFile, syncEngine } from '../../src/main/sync/engine';

// #5611: a pull used to delete the local vault, rename the download in and only then try to
// open it. Garbage in the sync location wiped the vault; an older genuine copy rolled it
// back. These tests drive the real sync engine and the filesystem backend; the vault is a
// fake whose "database" is JSON (the SQLCipher side is covered by sync-pull.spec.ts).

interface FakeVaultFile {
  password: string;
  createdAt: string;
  generation: number;
  hosts: string[];
  record?: SyncRecord | null;
}

const PASSWORD = 'correct horse';

class FakeVault {
  openPath: string | null = null;
  password: string | null = null;
  /** Make the next unlock fail, as if the swapped-in file were unreadable. */
  failNextUnlock = false;
  /** Locks asked for by the user or the system. */
  lockCount = 0;
  history: SyncHistoryEvent[] = [];
  device: unknown = null;
  /** Runs while the vault is closed for the swap / while it is being opened again. */
  duringSwap: (() => void) | null = null;
  duringUnlock: (() => void) | null = null;

  requestLock(): void {
    this.lockCount++;
    this.openPath = null;
    this.password = null;
  }

  read(dbPath: string): FakeVaultFile {
    return JSON.parse(readFileSync(dbPath, 'utf8')) as FakeVaultFile;
  }

  adapter(): ReturnType<typeof syncEngine.vault> {
    return {
      passwordFor: (dbPath) => (this.openPath === dbPath ? this.password : null),
      localInfo: async () => {
        const file = this.read(this.openPath!);
        return { ...this.info(file), empty: file.hosts.length === 0 };
      },
      inspect: async (dbPath, _salt, password) => {
        const file = this.read(dbPath); // throws on garbage
        if (file.password !== password) throw new Error('file is not a database');
        return this.info(file);
      },
      lock: () => {
        this.openPath = null;
        this.password = null;
        this.duringSwap?.();
      },
      lockRequests: () => this.lockCount,
      unlock: async (dbPath, password) => {
        const mark = this.lockCount;
        this.duringUnlock?.();
        if (mark !== this.lockCount) throw new Error('locked while opening');
        if (this.failNextUnlock) {
          this.failNextUnlock = false;
          throw new Error('file is not a database');
        }
        if (this.read(dbPath).password !== password) throw new Error('Wrong password');
        this.openPath = dbPath;
        this.password = password;
      },
      isOpen: (dbPath) => this.openPath === dbPath,
      writeRecord: async (record, generation) => {
        writeFileSync(
          this.openPath!,
          JSON.stringify({ ...this.read(this.openPath!), record, generation })
        );
      },
      addHistory: async (events) => void this.history.unshift(...[...events].reverse()),
      readDevice: async () => ({ settings: { folder: 'mine' }, history: null, securityEvents: [] }),
      prepare: async (file, _salt, _password, { record, generation, device }) => {
        this.device = device;
        writeFileSync(file, JSON.stringify({ ...this.read(file), record, generation }));
      },
    };
  }

  /** Add a host in the open vault, as the user would. */
  edit(host: string): void {
    const file = this.read(this.openPath!);
    writeFileSync(this.openPath!, JSON.stringify({ ...file, hosts: [...file.hosts, host] }));
  }

  private info(file: FakeVaultFile): VaultFileInfo & { digest: string } {
    return {
      createdAt: file.createdAt,
      generation: file.generation,
      record: file.record ?? null,
      digest: JSON.stringify(file.hosts),
    };
  }
}

describe('pullRefusal', () => {
  const info = (createdAt: string | null, generation: number): VaultFileInfo => ({
    createdAt,
    generation,
  });

  it('accepts the same vault at the same or a newer generation', () => {
    expect(pullRefusal(info('A', 3), info('A', 3))).toBeNull();
    expect(pullRefusal(info('A', 3), info('A', 4))).toBeNull();
  });

  it('refuses an older copy', () => {
    expect(pullRefusal(info('A', 5), info('A', 4))).toMatch(
      /older copy \(sync version 4, this device has 5\)/
    );
  });

  it('refuses a different vault once this one has synced', () => {
    expect(pullRefusal(info('A', 1), info('B', 9))).toMatch(/different vault/);
  });

  it('lets a vault that never synced adopt the remote one (second device)', () => {
    expect(pullRefusal(info('A', 0), info('B', 7))).toBeNull();
  });
});

describe('sync pull checks the download before replacing the vault', () => {
  let localDir: string;
  let remoteDir: string;
  let dbPath: string;
  let fake: FakeVault;
  const remoteDb = () => path.join(remoteDir, 'work.db');
  const remoteSalt = () => path.join(remoteDir, 'work.db.salt');
  const writeVault = (file: string, v: Partial<FakeVaultFile>) =>
    writeFileSync(
      file,
      JSON.stringify({
        password: PASSWORD,
        createdAt: 'A',
        generation: 0,
        hosts: [],
        ...v,
      })
    );

  beforeEach(async () => {
    localDir = mkdtempSync(path.join(tmpdir(), 'nexus-pull-local-'));
    remoteDir = mkdtempSync(path.join(tmpdir(), 'nexus-pull-remote-'));
    dbPath = path.join(localDir, 'work.db');
    writeVault(dbPath, { hosts: ['local-host'] });
    writeFileSync(dbPath + '.salt', 'local-salt');
    fake = new FakeVault();
    fake.openPath = dbPath;
    fake.password = PASSWORD;
    syncEngine.vault = () => fake.adapter();
    await syncEngine.configure({ type: 'filesystem', directoryPath: remoteDir });
  });

  afterEach(async () => {
    await syncEngine.disconnect();
    rmSync(localDir, { recursive: true, force: true });
    rmSync(remoteDir, { recursive: true, force: true });
  });

  const localHosts = () => fake.read(dbPath).hosts;
  const leftovers = () =>
    ['work.db.bak', 'work.db.salt.bak'].filter((f) => existsSync(path.join(localDir, f)));

  it('push bumps the generation in the copy it uploads', async () => {
    await syncEngine.push(dbPath);
    expect(fake.read(remoteDb()).generation).toBe(1);
    expect(fake.read(dbPath).generation).toBe(1);
  });

  it('refuses garbage and leaves the local vault as it was, open', async () => {
    writeFileSync(remoteDb(), 'not a vault at all');
    writeFileSync(remoteSalt(), 'x');
    const asked = await syncEngine.pull(dbPath);
    expect(asked).toMatchObject({ outcome: 'question', question: { remote: 'unreadable', canEnterPassword: true } });
    const { token } = (asked as { question: { token: string } }).question;
    await expect(syncEngine.pull(dbPath, { answer: { token, keep: 'remote' } })).rejects.toThrow(
      /doesn't open with this vault's password.*not changed/
    );
    await expect(syncEngine.pull(dbPath, { answer: { token, keep: 'remote', password: 'any' } })).rejects.toThrow(
      /doesn't open with that password.*not changed/
    );
    expect(localHosts()).toEqual(['local-host']);
    expect(readFileSync(dbPath + '.salt', 'utf8')).toBe('local-salt');
    expect(fake.openPath).toBe(dbPath);
    expect(leftovers()).toEqual([]);
  });

  for (const when of ['duringSwap', 'duringUnlock'] as const) {
    it(`leaves the vault locked when a lock comes in ${when} (#7436)`, async () => {
      writeVault(remoteDb(), { generation: 3, hosts: ['remote-host'] });
      writeFileSync(remoteSalt(), 'remote-salt');
      fake[when] = () => fake.requestLock();
      await syncEngine.pull(dbPath, { policy: 'keep_remote' });
      expect(fake.openPath).toBeNull();
      expect(fake.password).toBeNull();
      // The checked download is in place for the next unlock.
      expect(localHosts()).toEqual(['remote-host']);
    });
  }

  it('never takes a vault with another password by itself', async () => {
    writeVault(remoteDb(), { password: 'attacker', hosts: ['evil'] });
    writeFileSync(remoteSalt(), 'x');
    for (const request of ['pull', 'auto', 'launch'] as const) {
      for (const policy of ['ask', 'keep_local', 'keep_remote'] as const) {
        expect(await syncEngine.sync(request, dbPath, { policy })).toMatchObject({
          outcome: 'question',
          question: { remote: 'unreadable', canUseSynced: false },
        });
      }
    }
    expect(localHosts()).toEqual(['local-host']);
  });

  it('refuses an older copy put back in the sync location', async () => {
    await syncEngine.push(dbPath); // generation 1 remote
    const old = readFileSync(remoteDb());
    fake.edit('added later');
    await syncEngine.push(dbPath); // generation 2
    writeFileSync(remoteDb(), old);
    await expect(syncEngine.pull(dbPath)).rejects.toThrow(
      /older copy \(sync version 1, this device has 2\)/
    );
    expect(localHosts()).toEqual(['local-host', 'added later']);
  });

  it('refuses a different vault once this one has synced', async () => {
    await syncEngine.push(dbPath);
    writeVault(remoteDb(), { createdAt: 'B', generation: 5, hosts: ['other vault'] });
    await expect(syncEngine.pull(dbPath)).rejects.toThrow(/different vault/);
    expect(localHosts()).toEqual(['local-host']);
  });

  it('swaps in a newer copy of the same vault and keeps the old one as .bak', async () => {
    await syncEngine.push(dbPath);
    writeVault(remoteDb(), { generation: 2, hosts: ['from other device'] });
    writeFileSync(remoteSalt(), 'remote-salt');
    await syncEngine.pull(dbPath);
    expect(localHosts()).toEqual(['from other device']);
    expect(readFileSync(dbPath + '.salt', 'utf8')).toBe('remote-salt');
    expect(fake.openPath).toBe(dbPath);
    expect(fake.read(dbPath + '.bak').hosts).toEqual(['local-host']);
    expect(readFileSync(dbPath + '.salt.bak', 'utf8')).toBe('local-salt');
    // The sync settings stay this device's own.
    expect(fake.device).toMatchObject({ settings: { folder: 'mine' } });
  });

  it('puts the backup back when the swapped-in file will not open', async () => {
    await syncEngine.push(dbPath);
    writeVault(remoteDb(), { generation: 2, hosts: ['from other device'] });
    fake.failNextUnlock = true;
    await expect(syncEngine.pull(dbPath)).rejects.toThrow(/restored from its backup/);
    expect(localHosts()).toEqual(['local-host']);
    expect(readFileSync(dbPath + '.salt', 'utf8')).toBe('local-salt');
    expect(fake.openPath).toBe(dbPath);
  });

  it('refuses to pull when the vault is not open with a password', async () => {
    fake.openPath = null;
    writeVault(remoteDb(), { generation: 2 });
    writeFileSync(remoteSalt(), 'x');
    await expect(syncEngine.pull(dbPath)).rejects.toThrow(/needs this vault unlocked/);
    expect(localHosts()).toEqual(['local-host']);
  });

  // #7510: a pull used to replace unsynced changes, and a push what another device had synced.
  describe('when both sides changed', () => {
    const otherDevice = (hosts: string[]) =>
      writeVault(remoteDb(), { generation: 2, hosts, record: null });
    beforeEach(async () => {
      await syncEngine.push(dbPath);
      fake.edit('added here');
    });

    it('a pull over unsynced changes asks first, also after a restart', async () => {
      await syncEngine.disconnect(); // forgets everything it had in memory
      await syncEngine.configure({ type: 'filesystem', directoryPath: remoteDir });
      const result = await syncEngine.pull(dbPath);
      expect(result).toMatchObject({
        outcome: 'question',
        question: { direction: 'pull', remote: 'same', localChanged: true, canUseSynced: true },
      });
      expect(localHosts()).toEqual(['local-host', 'added here']);
      expect(syncEngine.getStatus().lastError).toMatch(/never pushed/);
    });

    it('a push over the changes of another device asks first', async () => {
      otherDevice(['local-host', 'added there']);
      const result = await syncEngine.push(dbPath);
      expect(result).toMatchObject({ outcome: 'question', question: { remote: 'changed' } });
      expect(fake.read(remoteDb()).hosts).toEqual(['local-host', 'added there']);
    });

    it('does what the answer says, once, for what the question was about', async () => {
      otherDevice(['local-host', 'added there']);
      const ask = async () => {
        const result = await syncEngine.push(dbPath);
        if (result.outcome !== 'question') throw new Error('no question');
        return result.question.token;
      };
      const stale = await ask();
      fake.edit('added meanwhile');
      expect((await syncEngine.push(dbPath, { answer: { token: stale, keep: 'remote' } })).outcome).toBe('question');
      expect(localHosts()).toContain('added meanwhile');

      const token = await ask();
      expect(await syncEngine.push(dbPath, { answer: { token, keep: 'local' } })).toEqual({ outcome: 'pushed' });
      const there = fake.read(remoteDb());
      expect(there.hosts).toEqual(['local-host', 'added here', 'added meanwhile']);
      // Newer than the copy it replaced, so the other device sees it as such.
      expect(there.generation).toBeGreaterThan(2);
      expect(await syncEngine.push(dbPath)).toEqual({ outcome: 'unchanged' });
    });

    it('the answer can be the synced copy', async () => {
      otherDevice(['from there']);
      const result = await syncEngine.pull(dbPath);
      if (result.outcome !== 'question') throw new Error('no question');
      const answer = { token: result.question.token, keep: 'remote' as const };
      expect(await syncEngine.pull(dbPath, { answer })).toEqual({ outcome: 'pulled' });
      expect(localHosts()).toEqual(['from there']);
    });

    it('follows the setting without asking', async () => {
      otherDevice(['from there']);
      expect(await syncEngine.pull(dbPath, { policy: 'keep_local' })).toEqual({ outcome: 'kept' });
      expect(localHosts()).toEqual(['local-host', 'added here']);
      expect(await syncEngine.push(dbPath, { policy: 'keep_local' })).toEqual({ outcome: 'pushed' });
      otherDevice(['from there again']);
      const there = fake.read(remoteDb());
      writeVault(remoteDb(), { ...there, generation: 9 });
      fake.edit('once more');
      expect(await syncEngine.push(dbPath, { policy: 'keep_remote' })).toEqual({ outcome: 'pulled' });
      expect(localHosts()).toEqual(['from there again']);
    });

    it('a push never goes over a file it cannot open without asking', async () => {
      writeFileSync(remoteDb(), 'something else');
      const result = await syncEngine.push(dbPath, { policy: 'keep_local' });
      expect(result).toMatchObject({
        outcome: 'question',
        question: { remote: 'unreadable', canUseSynced: false },
      });
      expect(readFileSync(remoteDb(), 'utf8')).toBe('something else');
    });

    it('keeps the events, newest first, without the settings in them (#7444)', async () => {
      await syncEngine.pull(dbPath);
      await syncEngine.push(dbPath);
      expect(fake.history.map((e) => [e.direction, e.outcome])).toEqual([
        ['push', 'success'],
        ['pull', 'conflict'],
        ['push', 'success'],
      ]);
      expect(JSON.stringify(fake.history)).not.toContain(PASSWORD);
    });
  });
});

describe('sameRemoteFile', () => {
  const at = (ms: number) => new Date(ms);
  it('matches on size and mtime, and ETag when both listings have one', () => {
    expect(sameRemoteFile({ size: 1, lastModified: at(5) }, { size: 1, lastModified: at(5) })).toBe(true);
    expect(sameRemoteFile({ size: 1, lastModified: at(5) }, { size: 2, lastModified: at(5) })).toBe(false);
    expect(sameRemoteFile({ size: 1, lastModified: at(5) }, { size: 1, lastModified: at(6) })).toBe(false);
    expect(
      sameRemoteFile({ size: 1, lastModified: at(5), etag: 'a' }, { size: 1, lastModified: at(5), etag: 'b' })
    ).toBe(false);
    expect(sameRemoteFile(null, { size: 1, lastModified: at(5) })).toBe(false);
  });
});

// #5661: every auto-sync tick downloaded the whole remote .db to hash it, and a remote_only
// pull downloaded it again.
describe('auto-sync ticks download only when the remote changed', () => {
  let localDir: string;
  let remoteDir: string;
  let dbPath: string;
  let fake: FakeVault;
  const remoteDb = () => path.join(remoteDir, 'work.db');
  let clock = Date.now() / 1000 - 3600;
  /** Another device writes the remote vault (with a new, distinct mtime). */
  const otherDeviceWrites = (v: Partial<FakeVaultFile>) => {
    writeFileSync(
      remoteDb(),
      JSON.stringify({ password: PASSWORD, createdAt: 'A', generation: 0, hosts: [], ...v })
    );
    clock += 10;
    utimesSync(remoteDb(), clock, clock);
  };

  beforeEach(async () => {
    localDir = mkdtempSync(path.join(tmpdir(), 'nexus-tick-local-'));
    remoteDir = mkdtempSync(path.join(tmpdir(), 'nexus-tick-remote-'));
    dbPath = path.join(localDir, 'work.db');
    writeFileSync(
      dbPath,
      JSON.stringify({ password: PASSWORD, createdAt: 'A', generation: 0, hosts: ['local-host'] })
    );
    writeFileSync(dbPath + '.salt', 'salt');
    fake = new FakeVault();
    fake.openPath = dbPath;
    fake.password = PASSWORD;
    syncEngine.vault = () => fake.adapter();
    await syncEngine.configure({ type: 'filesystem', directoryPath: remoteDir });
    await syncEngine.push(dbPath);
    syncEngine.downloads = 0;
  });

  afterEach(async () => {
    await syncEngine.disconnect();
    rmSync(localDir, { recursive: true, force: true });
    rmSync(remoteDir, { recursive: true, force: true });
  });

  const tick = () => syncEngine.sync('auto', dbPath);

  it('an unchanged remote costs no download, tick after tick', async () => {
    for (let i = 0; i < 3; i++) expect(await tick()).toEqual({ outcome: 'unchanged' });
    expect(syncEngine.downloads).toBe(0);
  });

  it('a changed remote is downloaded exactly once and swapped in', async () => {
    otherDeviceWrites({ generation: 2, hosts: ['from other device'] });
    expect(await tick()).toEqual({ outcome: 'pulled' });
    expect(syncEngine.downloads).toBe(1);
    expect(fake.read(dbPath).hosts).toEqual(['from other device']);
    // No temp files left behind, and the next tick sees nothing new.
    expect(readdirSync(localDir).filter((f) => f.startsWith('.sync_'))).toEqual([]);
    expect(await tick()).toEqual({ outcome: 'unchanged' });
    expect(syncEngine.downloads).toBe(1);
  });

  it('a remote touched without new bytes is downloaded once, then remembered', async () => {
    clock += 10;
    utimesSync(remoteDb(), clock, clock);
    expect(await tick()).toEqual({ outcome: 'unchanged' });
    expect(await tick()).toEqual({ outcome: 'unchanged' });
    expect(syncEngine.downloads).toBe(1);
  });

  it('pushes a local change, and leaves a conflict for the user, said once', async () => {
    fake.edit('edited here');
    expect(await tick()).toEqual({ outcome: 'pushed' });
    fake.edit('edited again');
    otherDeviceWrites({ generation: 9, hosts: ['edited there'] });
    syncEngine.downloads = 0;
    for (let i = 0; i < 3; i++) expect((await tick()).outcome).toBe('question');
    expect(syncEngine.downloads).toBe(1);
    expect(fake.history.filter((e) => e.outcome === 'conflict')).toHaveLength(1);
    expect(syncEngine.getStatus().lastError).toMatch(/both changed/);
    expect(fake.read(dbPath).hosts).toEqual(['local-host', 'edited here', 'edited again']);
    expect(fake.read(remoteDb()).hosts).toEqual(['edited there']);
  });

  it('a pull without a tick first still downloads the file itself', async () => {
    otherDeviceWrites({ generation: 2, hosts: ['from other device'] });
    await syncEngine.pull(dbPath);
    expect(syncEngine.downloads).toBe(1);
    expect(fake.read(dbPath).hosts).toEqual(['from other device']);
  });
});

// #5885: a hardware-key (passwordless) vault has no .salt; every push failed with ENOENT.
describe('vaults without a .salt', () => {
  let localDir: string;
  let remoteDir: string;
  let dbPath: string;
  let fake: FakeVault;
  const remote = (f: string) => path.join(remoteDir, f);
  const write = (file: string, v: Partial<FakeVaultFile>) =>
    writeFileSync(
      file,
      JSON.stringify({ password: PASSWORD, createdAt: 'A', generation: 0, hosts: [], ...v })
    );

  beforeEach(async () => {
    localDir = mkdtempSync(path.join(tmpdir(), 'nexus-nosalt-local-'));
    remoteDir = mkdtempSync(path.join(tmpdir(), 'nexus-nosalt-remote-'));
    dbPath = path.join(localDir, 'Main Vault.db');
    write(dbPath, { hosts: ['local-host'] });
    fake = new FakeVault();
    fake.openPath = dbPath;
    fake.password = null; // opened with the hardware key: no master password
    syncEngine.vault = () => fake.adapter();
    await syncEngine.configure({ type: 'filesystem', directoryPath: remoteDir });
  });

  afterEach(async () => {
    await syncEngine.disconnect();
    rmSync(localDir, { recursive: true, force: true });
    rmSync(remoteDir, { recursive: true, force: true });
  });

  it('push uploads the .db alone and succeeds', async () => {
    await syncEngine.push(dbPath);
    expect(existsSync(remote('Main Vault.db'))).toBe(true);
    expect(existsSync(remote('Main Vault.db.salt'))).toBe(false);
    expect(syncEngine.getStatus().lastError).toBeNull();
  });

  it('push from a vault with a .salt still uploads both', async () => {
    writeFileSync(dbPath + '.salt', 'the-salt');
    await syncEngine.push(dbPath);
    expect(readFileSync(remote('Main Vault.db.salt'), 'utf8')).toBe('the-salt');
  });

  it('pull says plainly that a passwordless vault cannot pull, and never takes a stale remote salt', async () => {
    write(remote('Main Vault.db'), { generation: 3, hosts: ['elsewhere'] });
    writeFileSync(remote('Main Vault.db.salt'), 'salt from an earlier push');
    syncEngine.downloads = 0;
    const err = await syncEngine.pull(dbPath).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe(NO_PASSWORD_PULL);
    expect((err as Error).message).not.toMatch(/ENOENT|\.salt|[\/]/);
    expect(syncEngine.downloads).toBe(0);
    expect(existsSync(dbPath + '.salt')).toBe(false);
    expect(fake.read(dbPath).hosts).toEqual(['local-host']);
  });

  it('a pull whose synced copy has no .salt is checked as usual and keeps the local salt', async () => {
    writeFileSync(dbPath + '.salt', 'local-salt');
    fake.password = PASSWORD;
    write(remote('Main Vault.db'), { generation: 2, hosts: ['from other device'] });
    await syncEngine.pull(dbPath, { policy: 'keep_remote' });
    expect(fake.read(dbPath).hosts).toEqual(['from other device']);
    expect(readFileSync(dbPath + '.salt', 'utf8')).toBe('local-salt');
  });
});
