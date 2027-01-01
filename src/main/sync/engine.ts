/**
 * Sync orchestration engine — coordinates vault file sync across pluggable backends.
 */

import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { BrowserWindow } from 'electron';
import { IPC, VAULT_SALT_EXTENSION, VAULT_FILE_EXTENSION } from '@shared/constants';
import type {
  BackendConfig,
  ConflictResolution,
  KnownHost,
  SyncAnswer,
  SyncBackendType,
  SyncHistoryEvent,
  SyncQuestion,
  SyncResult,
} from '@shared/types';
import type { FileMetadata, SyncBackend, SyncStatus } from './types';
import { SFTPSyncBackend } from './backends/sftp';
import { FilesystemSyncBackend } from './backends/filesystem';
// The FTP and S3 backends (with basic-ftp and @aws-sdk/client-s3, ~170 ms to load) are required
// on first use, not at start-up: most vaults never sync that way (#5665). Plain require(), as
// for electron-updater. (vitest can't require() our .ts sources, so tests build those two
// backends directly; SFTP and filesystem stay static: ssh2 loads anyway.)
import { verifyAndSwap, type SyncVault } from './pull-check';
import {
  allMarks,
  compare,
  decide,
  recordOf,
  withBase,
  withSent,
  type Comparison,
  type LocalInfo,
  type RemoteFile,
  type SyncMark,
  type SyncRecord,
  type SyncRequest,
} from './sync-record';
import { withTimeLimit } from './time-limit';

/** The whole upload after a lock, connecting included, may take this long (#7447). */
const LOCK_PUSH_LIMIT_MS = 120_000;

/** A copy of the (encrypted) vault, to upload. */
interface UploadCopy {
  /** Temporary folder with the copy; removed after the upload. */
  dir: string;
  dbName: string;
  saltName: string | null;
  vaultPath: string;
  /** The vault as it was, and the mark the copy carries (#7510). */
  local: LocalInfo;
  mark: SyncMark;
}

/** A copy made before a lock and uploaded after it (#7447). */
export interface LockPush extends UploadCopy {
  config: BackendConfig;
  /** SSH host keys trusted by the vault: it can't be asked once it is locked. */
  knownHosts: KnownHost[];
}

/** The synced copy isn't one this vault knows, and a locked vault can't look inside it. */
export const LOCK_PUSH_CONFLICT =
  'The synced copy was changed by another device, so nothing was uploaded. Unlock this vault and ' +
  'sync it to choose what to keep.';

const CONFLICT =
  'This vault and the synced copy both changed. Nothing was replaced: use Push or Pull in ' +
  'Settings, Vault Sync to choose what to keep.';
const CONFLICT_KINDS: Record<SyncQuestion['remote'], string> = {
  same: 'This vault has changes that were never pushed. Nothing was replaced.',
  changed: CONFLICT,
  different: 'The sync location holds a different vault. Nothing was replaced.',
  unreadable: "The synced copy doesn't open with this vault's password. Nothing was replaced.",
};

export interface SyncOptions {
  /** Connect with these settings first. Without them the backend from configure() is used. */
  config?: BackendConfig;
  /** What to do when both sides changed. Default: ask. */
  policy?: ConflictResolution;
  /** The user's answer to an earlier question. */
  answer?: SyncAnswer;
}

/**
 * The vault engine as a pull/push needs it. Required lazily: the vault module loads the
 * native SQLCipher binding, which the sync unit tests don't need.
 */
function engineVault(): EngineVault {
  const { vaultEngine } = require('../vault/index');
  const openAt = (dbPath: string) =>
    vaultEngine.isUnlocked() && vaultEngine.getVaultPath() === dbPath;
  // The key of the vault the swap closed: reopening it (same salt) then needs no Argon2id (#5661).
  let held: { key: Buffer; salt: string } | null = null;
  const forget = () => {
    held?.key.fill(0);
    held = null;
  };
  return {
    passwordFor: (dbPath) => (openAt(dbPath) ? vaultEngine.getCurrentPassword() : null),
    localInfo: async () => ({
      ...(await vaultEngine.readSyncInfo()),
      ...(await vaultEngine.readContent()),
    }),
    inspect: (dbPath, saltPath, password) => vaultEngine.inspectFile(dbPath, saltPath, password),
    lock: () => {
      forget();
      held = vaultEngine.lockKeepingKey();
    },
    unlock: async (dbPath, password) => {
      await vaultEngine.unlock(dbPath, password, held);
      forget();
    },
    lockRequests: () => vaultEngine.lockRequests(),
    forget,
    isOpen: openAt,
    writeRecord: (record, generation) => vaultEngine.writeSyncRecord(record, generation),
    addHistory: (events) => vaultEngine.addSyncHistory(events),
    readDevice: () => vaultEngine.readDeviceSyncState(),
    prepare: (dbPath, saltPath, password, state) =>
      vaultEngine.prepareFile(dbPath, saltPath, password, state),
  };
}

/** A pull from a vault that has no master password (hardware-key passwordless, #5885). */
export const NO_PASSWORD_PULL =
  "This vault opens with a hardware key and has no master password, so a pull can't check " +
  'the synced copy before it replaces this one. Push still works; to bring a vault to this ' +
  'device, create a vault with a master password here and pull into that.';

async function fileExists(file: string): Promise<boolean> {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

type EngineVault = SyncVault & {
  isOpen(dbPath: string): boolean;
  /** Keep the sync marks and the generation in the open vault (sync-record.ts). */
  writeRecord(record: SyncRecord, generation: number): Promise<void>;
  addHistory(events: SyncHistoryEvent[]): Promise<void>;
  /** Drop any key kept between lock() and unlock(). */
  forget?(): void;
};

/** True when two listings describe the same remote file (size, mtime, and ETag when both have one). */
export function sameRemoteFile(a: FileMetadata | null, b: FileMetadata | null): boolean {
  if (!a || !b) return false;
  if (a.size !== b.size) return false;
  if (new Date(a.lastModified).getTime() !== new Date(b.lastModified).getTime()) return false;
  if (a.etag && b.etag && a.etag !== b.etag) return false;
  return true;
}

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

class SyncEngine {
  private backend: SyncBackend | null = null;
  private status: SyncStatus = {
    syncing: false,
    lastSyncAt: null,
    lastError: null,
    direction: 'idle',
  };
  private mainWindow: BrowserWindow | null = null;
  /**
   * The synced .db as it was last looked at. While a listing still matches it, an automatic sync
   * with nothing to do downloads nothing (#5661).
   */
  private lastRemote: { meta: FileMetadata; file: RemoteFile } | null = null;
  /** The conflict the user was last told about, so an automatic sync says it once. */
  private toldConflict: string | null = null;
  /** What this app uploaded since it started: a push can finish after the copy for a lock is made. */
  private ownUploads: SyncMark[] = [];
  /** Events of a vault that was locked by then; they go into its history once it is open. */
  private pendingHistory: Array<{ vaultPath: string; event: SyncHistoryEvent }> = [];
  /** The config the backend was set up with, to tell whether a lock's upload went to it too. */
  private configKey: string | null = null;
  /** The last configure() failed, so lastError is its message. */
  private configureFailed = false;
  /** The last sync that was started. The next one waits for it. Never rejects. */
  private running: Promise<unknown> = Promise.resolve();
  private active = 0;
  /** The upload of a vault that was just locked. Pushes and pulls wait for it. Never rejects. */
  private lockPush: Promise<void> | null = null;
  /** How long that upload may take, replaceable in tests. */
  lockPushLimitMs = LOCK_PUSH_LIMIT_MS;
  /** Remote .db downloads, counted for tests. */
  downloads = 0;
  /** The vault, replaceable in tests. */
  vault: () => EngineVault = engineVault;

  /**
   * Set the main BrowserWindow so the engine can emit status updates to the renderer.
   */
  setMainWindow(win: BrowserWindow): void {
    this.mainWindow = win;
  }

  /**
   * Create the appropriate backend instance for the given type.
   */
  createBackend(type: SyncBackendType): SyncBackend {
    switch (type) {
      case 'sftp':
        return new SFTPSyncBackend();
      case 'ftp':
        return new (require('./backends/ftp').FTPSyncBackend)();
      case 's3':
        return new (require('./backends/s3').S3SyncBackend)();
      case 'filesystem':
        return new FilesystemSyncBackend();
      default:
        throw new Error(`Unsupported sync backend type: ${type}`);
    }
  }

  /**
   * Configure and connect to a sync backend.
   */
  async configure(config: BackendConfig): Promise<void> {
    // Disconnect any existing backend first
    if (this.backend) {
      try {
        await this.backend.disconnect();
      } catch {
        // Ignore disconnect errors during reconfiguration
      }
    }

    const key = JSON.stringify(config);
    if (key !== this.configKey) this.lastRemote = null;
    this.configKey = null;
    try {
      this.backend = this.createBackend(config.type);
      await this.backend.connect(config);
    } catch (err: unknown) {
      // Shown in the sync status, so a location that can't be reached isn't a silent one (#7447).
      this.configureFailed = true;
      this.status = { ...this.status, lastError: err instanceof Error ? err.message : String(err) };
      this.emitStatus({ state: 'error' });
      throw err;
    }
    if (this.configureFailed) {
      this.configureFailed = false;
      this.status = { ...this.status, lastError: null };
      this.emitStatus();
    }
    this.configKey = key;
  }

  /**
   * Test the current backend connection.
   */
  async testConnection(): Promise<boolean> {
    if (!this.backend) {
      return false;
    }
    try {
      return await this.backend.testConnection();
    } catch {
      return false;
    }
  }

  /**
   * Calculate the SHA-256 hash of a file.
   */
  async calculateFileHash(filePath: string): Promise<string> {
    const data = await fs.readFile(filePath);
    return crypto.createHash('sha256').update(data).digest('hex');
  }

  /** Upload the vault, unless that would undo something nobody decided on (#7510). */
  push(vaultPath: string, options?: SyncOptions): Promise<SyncResult> {
    return this.sync('push', vaultPath, options);
  }

  /** Bring the synced copy in, with the same care for what was changed here. */
  pull(vaultPath: string, options?: SyncOptions): Promise<SyncResult> {
    return this.sync('pull', vaultPath, options);
  }

  /** True while a sync runs or waits. */
  isBusy(): boolean {
    return this.active > 0;
  }

  /**
   * Compare the vault with the synced copy, decide (sync-record.ts), and push, pull, ask or leave
   * it. One at a time: the next one waits, and all of them wait for the upload after a lock.
   */
  sync(request: SyncRequest, vaultPath: string, options: SyncOptions = {}): Promise<SyncResult> {
    return this.alone(() => this.syncNow(request, vaultPath, options));
  }

  /** Run `task` while no sync runs: the next one waits for it. */
  async alone<T>(task: () => Promise<T>): Promise<T> {
    const previous = this.running;
    // Only one that is on its way already: a later one waits for this sync.
    const lockPush = this.lockPush;
    this.active++;
    const work = (async () => {
      await previous;
      await lockPush;
      return task();
    })();
    this.running = work.catch(() => {});
    try {
      return await work;
    } finally {
      this.active--;
    }
  }

  private async syncNow(
    request: SyncRequest,
    dbPath: string,
    { config, policy: setting = 'ask', answer }: SyncOptions
  ): Promise<SyncResult> {
    const remotePassword = answer?.password;
    // Someone who types a password wants that copy: ask about changes here, whatever the setting.
    const policy = remotePassword ? 'ask' : setting;
    const manual = request === 'push' || request === 'pull';
    let direction: 'push' | 'pull' = request === 'pull' || request === 'launch' ? 'pull' : 'push';
    const saltPath = dbPath + VAULT_SALT_EXTENSION;
    const stamp = Date.now();
    const tmp = path.join(path.dirname(dbPath), `.sync_tmp_${stamp}`);
    const files = { db: tmp + VAULT_FILE_EXTENSION, salt: tmp + VAULT_SALT_EXTENSION };
    const vault = this.vault();
    if (manual) this.setStatusSyncing(direction);

    try {
      if (!vault.isOpen(dbPath)) throw new Error('Sync needs this vault unlocked.');
      if (config) await this.configure(config);
      if (!this.backend) throw new Error('No sync backend configured');
      const backend = this.backend;
      const dbName = path.basename(dbPath);

      const meta = await backend.getRemoteMetadata(dbName);
      // A pull checks the download with the vault's master password (#5611). Say so before
      // downloading anything when there is none (#5885).
      const canPull = !!vault.passwordFor(dbPath) || (await fileExists(saltPath));
      if (meta && request === 'pull' && !canPull) throw new Error(NO_PASSWORD_PULL);

      let local = await vault.localInfo();
      const look = (remote: RemoteFile | null) => {
        const comparison = compare(local, remote);
        return { comparison, action: decide(request, comparison, policy), remote };
      };
      let seen = look(null);
      if (meta) {
        const unchanged = !manual && sameRemoteFile(this.lastRemote?.meta ?? null, meta);
        if (unchanged) seen = look(this.lastRemote!.file);
        // Before anything is replaced, look at the synced copy itself and not at its listing.
        if (!unchanged || (seen.action !== 'nothing' && seen.action !== 'ask')) {
          seen = look(await this.fetchRemote(vault, local, dbPath, files, meta, remotePassword));
        }
      }
      const { comparison, remote } = seen;
      if (remotePassword && comparison.state === 'unreadable') {
        throw new Error("The synced copy doesn't open with that password. Your local vault was not changed.");
      }
      let { action } = seen;

      const question = remote ? this.question(direction, comparison, local, remote, canPull, dbPath) : null;
      if (answer && answer.token === question?.token) {
        action = answer.keep === 'local' ? 'push' : 'pull';
      }
      if (action !== 'pull' && comparison.mark) {
        // That upload was never seen through: its .salt may be missing there.
        const { id } = comparison.mark;
        const unconfirmed = local.record?.sent.some((m) => m.id === id);
        if (action === 'nothing' && unconfirmed && (await fileExists(saltPath))) {
          await backend.upload(saltPath, path.basename(saltPath));
        }
        local = await this.rememberBase(vault, local, comparison.mark);
      }

      switch (action) {
        case 'push':
          direction = 'push';
          this.setStatusSyncing('push');
          await this.upload(vault, dbPath, local, remote?.info?.generation ?? 0);
          break;
        case 'pull':
          direction = 'pull';
          if (!canPull) throw new Error(NO_PASSWORD_PULL);
          this.setStatusSyncing('pull');
          await this.swapIn(vault, dbPath, local, files, remote!, remotePassword);
          break;
        case 'ask': {
          const text = CONFLICT_KINDS[question!.remote];
          const news = manual || this.toldConflict !== question!.token;
          this.toldConflict = question!.token;
          await this.finish(dbPath, direction, text, news ? 'conflict' : null, text);
          return { outcome: 'question', question: question! };
        }
        case 'keep':
          await this.finish(dbPath, direction, null, 'conflict', "This vault's changes were kept, as set.");
          return { outcome: 'kept' };
        case 'nothing':
          await this.finish(dbPath, direction, null, manual ? 'success' : null, 'Already up to date');
          return { outcome: 'unchanged' };
      }
      this.toldConflict = null;
      const pushed = action === 'push';
      await this.finish(dbPath, direction, null, 'success', pushed ? 'Pushed vault to remote' : 'Pulled vault from remote');
      return { outcome: pushed ? 'pushed' : 'pulled' };
    } catch (err: unknown) {
      const text = messageOf(err);
      // An automatic sync that keeps failing the same way is one line in the history.
      const news = manual || this.lastEventError !== text;
      await this.finish(dbPath, direction, text, news ? 'error' : null, text);
      throw err;
    } finally {
      vault.forget?.();
      for (const file of [files.db, files.salt]) await fs.unlink(file).catch(() => {});
    }
  }

  /** Download the synced .db, and look inside unless it is one of our own uploads. */
  private async fetchRemote(
    vault: EngineVault,
    local: LocalInfo,
    dbPath: string,
    files: { db: string; salt: string },
    meta: FileMetadata,
    remotePassword?: string
  ): Promise<RemoteFile> {
    const dbName = path.basename(dbPath);
    this.downloads++;
    await this.backend!.download(dbName, files.db);
    const hash = await this.calculateFileHash(files.db);
    const file: RemoteFile = { hash, info: null, digest: null };
    if (!allMarks(recordOf(local)).some((m) => m.hash === hash)) {
      await this.fetchSalt(dbName, files.salt);
      try {
        const { digest, ...info } = await vault.inspect(
          files.db,
          files.salt,
          remotePassword ?? vault.passwordFor(dbPath)
        );
        Object.assign(file, { info, digest });
      } catch {
        // Not a vault that opens with this password or key: compare() says "unreadable"
      }
    }
    this.lastRemote = { meta, file };
    return file;
  }

  /** The synced copy's salt, if it has one (without one it won't open with a password). */
  private async fetchSalt(dbName: string, to: string): Promise<void> {
    const saltName = dbName + VAULT_SALT_EXTENSION;
    if ((await fileExists(to)) || !(await this.backend!.getRemoteMetadata(saltName))) return;
    await this.backend!.download(saltName, to);
  }

  private question(
    direction: 'push' | 'pull',
    { state, localChanged, adoptable }: Comparison,
    local: LocalInfo,
    remote: RemoteFile,
    canPull: boolean,
    dbPath: string
  ): SyncQuestion {
    return {
      direction,
      remote: state === 'different' || state === 'unreadable' || state === 'same' ? state : 'changed',
      localChanged,
      canUseSynced: canPull && adoptable && state !== 'unreadable' && state !== 'older',
      canEnterPassword: state === 'unreadable' && !!this.vault().passwordFor(dbPath),
      // With the state: what was answered before the copy could be read doesn't count after.
      token: crypto.createHash('sha256').update(`${remote.hash} ${local.digest} ${state}`).digest('hex'),
    };
  }

  /** Both sides turned out to have this sync: count from there. */
  private async rememberBase(vault: EngineVault, local: LocalInfo, mark: SyncMark): Promise<LocalInfo> {
    const record = recordOf(local);
    if (record.base?.id === mark.id && record.base.hash === mark.hash && record.base.digest === mark.digest) {
      return local;
    }
    const next = withBase(record, mark);
    const generation = Math.max(local.generation, mark.generation);
    await vault.writeRecord(next, generation);
    return { ...local, record: next, generation };
  }

  private async upload(
    vault: EngineVault,
    dbPath: string,
    local: LocalInfo,
    remoteGeneration: number
  ): Promise<void> {
    const copy = await this.copyForUpload(vault, dbPath, local, remoteGeneration);
    try {
      await this.backend!.upload(path.join(copy.dir, copy.dbName), copy.dbName);
      if (copy.saltName) await this.backend!.upload(path.join(copy.dir, copy.saltName), copy.saltName);
      if (vault.isOpen(dbPath)) await this.rememberBase(vault, await vault.localInfo(), copy.mark);
      await this.noteUploaded(this.backend!, copy);
    } finally {
      await this.discardLockPush(copy);
    }
  }

  private async noteUploaded(backend: SyncBackend, copy: UploadCopy): Promise<void> {
    const meta = await backend.getRemoteMetadata(copy.dbName).catch(() => null);
    this.lastRemote = meta && { meta, file: { hash: copy.mark.hash!, info: null, digest: null } };
  }

  /** Check the download and swap it in, then note in it that both sides have it now. */
  private async swapIn(
    vault: EngineVault,
    dbPath: string,
    local: LocalInfo,
    files: { db: string; salt: string },
    remote: RemoteFile,
    remotePassword?: string
  ): Promise<void> {
    const saltPath = dbPath + VAULT_SALT_EXTENSION;
    await this.fetchSalt(path.basename(dbPath), files.salt);
    // Never delete the local vault for a file nobody checked: it must open with this
    // vault's password (or the one the user typed for it), be this vault and not be older (#5611).
    await verifyAndSwap(vault, {
      dbPath,
      saltPath,
      tmpDb: files.db,
      tmpSalt: files.salt,
      remoteHash: remote.hash,
      localDigest: local.digest,
      remotePassword,
    });
  }

  // --- Sync on lock (#7447) ---
  // The Lock button must work at once, also when the sync server hangs. So the vault file is
  // copied first (it is encrypted, the same file every push uploads), the vault is locked, and
  // the copy is uploaded in the background.

  /** Copy the open vault for an upload after the lock. Null when a pull is replacing the file. */
  async prepareLockPush(
    vaultPath: string,
    config: BackendConfig,
    knownHosts: KnownHost[] = []
  ): Promise<LockPush | null> {
    if (this.status.syncing && this.status.direction === 'pull') return null;
    const vault = this.vault();
    const local = await vault.localInfo();
    return { ...(await this.copyForUpload(vault, vaultPath, local, 0)), config, knownHosts };
  }

  /**
   * Copy the (encrypted) vault with a mark of its own in it, and keep the mark and the copy's hash
   * in the vault: whatever happens to the upload, this copy is recognised later (#7510).
   */
  private async copyForUpload(
    vault: EngineVault,
    vaultPath: string,
    local: LocalInfo,
    remoteGeneration: number
  ): Promise<UploadCopy> {
    // Higher than anything seen so far, so a pull can tell an older copy that was put back in
    // the sync location (#5611).
    const generation = Math.max(local.generation, remoteGeneration) + 1;
    const mark: SyncMark = { id: crypto.randomUUID(), generation, digest: local.digest, hash: null };
    // Another upload may have noted its own mark in the meantime: add to what is there now.
    const note = async () => {
      const now = await vault.localInfo();
      await vault.writeRecord(withSent(recordOf(now), mark), Math.max(now.generation, generation));
    };
    await note();

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nexus-sync-'));
    try {
      const dbName = path.basename(vaultPath);
      await fs.copyFile(vaultPath, path.join(dir, dbName));
      let saltName: string | null = null;
      // A hardware-key (passwordless) vault has no .salt (#5885).
      if (await fileExists(vaultPath + VAULT_SALT_EXTENSION)) {
        saltName = dbName + VAULT_SALT_EXTENSION;
        await fs.copyFile(vaultPath + VAULT_SALT_EXTENSION, path.join(dir, saltName));
      }
      mark.hash = await this.calculateFileHash(path.join(dir, dbName));
      await note();
      this.ownUploads.push(mark);
      return { vaultPath, dir, dbName, saltName, local, mark };
    } catch (err) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }

  /** Throw away a copy that won't be uploaded. */
  async discardLockPush(prepared: UploadCopy): Promise<void> {
    await fs.rm(prepared.dir, { recursive: true, force: true }).catch(() => {});
  }

  /** Upload the copy in the background. The outcome goes to the window (reportLockPush). */
  startLockPush(prepared: LockPush): void {
    const push = this.runLockPush(prepared, this.lockPush).finally(() => {
      if (this.lockPush === push) this.lockPush = null;
    });
    this.lockPush = push;
  }

  /** Resolves once no upload after a lock is running, or after `ms`. */
  async lockPushSettled(ms: number): Promise<void> {
    if (!this.lockPush) return;
    await withTimeLimit(this.lockPush, ms, 'still uploading').catch(() => {});
  }

  hasLockPush(): boolean {
    return this.lockPush !== null;
  }

  private async runLockPush(prepared: LockPush, previous: Promise<void> | null): Promise<void> {
    const { config, knownHosts, dir, dbName, saltName, vaultPath } = prepared;
    let backend: SyncBackend | null = null;
    let stopped = false;
    let uploaded = false;
    const running = this.running;
    const step = async <T>(work: () => Promise<T>): Promise<T> => {
      if (stopped) throw new Error('stopped');
      return work();
    };

    await previous;
    this.setStatusSyncing('push');
    try {
      const upload = async (): Promise<void> => {
        // A push that was already running may still be writing the same remote file.
        await running;
        const own = await step(async () => (backend = this.createBackend(config.type)));
        await step(() => own.connect(config, { knownHosts }));
        if (!(await step(() => this.mayReplace(own, prepared)))) return;
        await step(() => own.upload(path.join(dir, dbName), dbName));
        if (saltName) await step(() => own.upload(path.join(dir, saltName), saltName));
        uploaded = true;

        // The next automatic sync needn't download it again, if it looks in the same place.
        if (this.configKey === JSON.stringify(config)) {
          await step(() => this.noteUploaded(own, prepared));
        }
      };
      await withTimeLimit(
        upload(),
        this.lockPushLimitMs,
        'The sync location took too long to answer',
        () => {
          stopped = true;
        }
      );
      await this.finish(vaultPath, 'push', null, uploaded ? 'success' : null, 'Pushed vault to remote');
      this.reportLockPush(null);
    } catch (err: unknown) {
      const message = messageOf(err);
      const outcome = message === LOCK_PUSH_CONFLICT ? 'conflict' : 'error';
      await this.finish(vaultPath, 'push', message, outcome, message);
      this.reportLockPush(message);
    } finally {
      stopped = true;
      await (backend as SyncBackend | null)?.disconnect().catch(() => {});
      await this.discardLockPush(prepared);
    }
  }

  /**
   * Whether the copy made before a lock may go over the synced one: only over a copy this vault
   * knows, by its hash. The vault is locked, so there is no key to look inside another one (#7510).
   */
  private async mayReplace(backend: SyncBackend, { dir, dbName, local }: UploadCopy): Promise<boolean> {
    if (!(await backend.getRemoteMetadata(dbName))) return true;
    const there = path.join(dir, 'synced-copy');
    await backend.download(dbName, there);
    const hash = await this.calculateFileHash(there);
    const mark = [...allMarks(recordOf(local)), ...this.ownUploads].find((m) => m.hash === hash);
    if (!mark) throw new Error(LOCK_PUSH_CONFLICT);
    return mark.digest !== local.digest;
  }

  /**
   * Tell the window how the sync before the last lock went: null when it worked. A failure stays
   * on screen until it is dismissed, on the lock screen without the details (LockSyncNotice).
   */
  reportLockPush(error: string | null): void {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send(IPC.SYNC_LOCK_RESULT, error);
    }
  }

  /** Put the events of a sync that ended after the lock into the vault, now that it is open. */
  async flushHistory(vaultPath: string): Promise<void> {
    const mine = this.pendingHistory.filter((p) => p.vaultPath === vaultPath);
    if (mine.length === 0) return;
    this.pendingHistory = this.pendingHistory.filter((p) => p.vaultPath !== vaultPath);
    await this.vault().addHistory(mine.map((p) => p.event)).catch(() => {});
  }

  /**
   * Get the current sync status.
   */
  getStatus(): SyncStatus {
    return { ...this.status };
  }

  /**
   * Disconnect the backend and clean up all resources.
   */
  async disconnect(): Promise<void> {
    if (this.backend) {
      try {
        await this.backend.disconnect();
      } catch {
        // Swallow disconnect errors during cleanup
      }
      this.backend = null;
    }

    this.configKey = null;
    this.configureFailed = false;
    this.lastRemote = null;
    this.toldConflict = null;
    this.lastEventError = null;
    this.status = { syncing: false, lastSyncAt: null, lastError: null, direction: 'idle' };
    this.emitStatus();
  }

  // --- Private helpers ---

  private setStatusSyncing(direction: 'push' | 'pull'): void {
    this.status = { ...this.status, syncing: true, direction, lastError: null };
    this.emitStatus({ state: 'syncing' });
  }

  /** The error of the last event in the history. */
  private lastEventError: string | null = null;

  /**
   * End of a sync: the status, and with an `outcome` a line in the vault's history (#7444).
   * `details` is shown as it is: an error message of the backend, never its settings.
   */
  private async finish(
    vaultPath: string,
    direction: 'push' | 'pull',
    error: string | null,
    outcome: SyncHistoryEvent['outcome'] | null,
    details: string
  ): Promise<void> {
    const now = new Date().toISOString();
    this.status = {
      syncing: false,
      lastSyncAt: error || outcome === 'conflict' ? this.status.lastSyncAt : now,
      lastError: error,
      direction: 'idle',
    };
    const event: SyncHistoryEvent | undefined = outcome
      ? { id: crypto.randomUUID(), timestamp: now, direction, outcome, details }
      : undefined;
    if (event || !error) this.lastEventError = error;
    if (event) {
      const vault = this.vault();
      if (vault.isOpen(vaultPath)) await vault.addHistory([event]).catch(() => {});
      else this.pendingHistory.push({ vaultPath, event });
    }
    this.emitStatus({ state: error ? 'error' : 'synced', event });
  }

  private emitStatus(extra: { state?: string; event?: unknown } = {}): void {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send(IPC.SYNC_STATUS_UPDATE, {
        ...this.status,
        ...extra,
      });
    }
  }
}

export const syncEngine = new SyncEngine();
