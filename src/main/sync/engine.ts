/**
 * Sync orchestration engine — coordinates vault file sync across pluggable backends.
 */

import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { BrowserWindow } from 'electron';
import { IPC, VAULT_SALT_EXTENSION, VAULT_FILE_EXTENSION } from '@shared/constants';
import type { BackendConfig, KnownHost, SyncBackendType } from '@shared/types';
import type { FileMetadata, SyncBackend, SyncStatus } from './types';
import { SFTPSyncBackend } from './backends/sftp';
import { FilesystemSyncBackend } from './backends/filesystem';
// The FTP and S3 backends (with basic-ftp and @aws-sdk/client-s3, ~170 ms to load) are required
// on first use, not at start-up: most vaults never sync that way (#5665). Plain require(), as
// for electron-updater. (vitest can't require() our .ts sources, so tests build those two
// backends directly; SFTP and filesystem stay static: ssh2 loads anyway.)
import { verifyAndSwap, type SyncVault } from './pull-check';
import { withTimeLimit } from './time-limit';

/** The whole upload after a lock, connecting included, may take this long (#7447). */
const LOCK_PUSH_LIMIT_MS = 120_000;

/** A copy of the (encrypted) vault, made before a lock and uploaded after it (#7447). */
export interface LockPush {
  config: BackendConfig;
  /** SSH host keys trusted by the vault: it can't be asked once it is locked. */
  knownHosts: KnownHost[];
  /** Temporary folder with the copy; removed after the upload. */
  dir: string;
  dbName: string;
  saltName: string | null;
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
    localInfo: () => vaultEngine.readSyncInfo(),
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
    bumpGenerationIfOpen: async (dbPath) => {
      if (openAt(dbPath)) await vaultEngine.bumpSyncGeneration();
    },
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
  bumpGenerationIfOpen(dbPath: string): Promise<void>;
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

class SyncEngine {
  private backend: SyncBackend | null = null;
  private syncTimer: NodeJS.Timeout | null = null;
  private status: SyncStatus = {
    syncing: false,
    lastSyncAt: null,
    lastError: null,
    direction: 'idle',
  };
  private mainWindow: BrowserWindow | null = null;
  private lastSyncHash: string | null = null;
  /**
   * The remote .db as listed right after the last push or pull. While a listing still matches
   * it, the remote hasn't changed and an auto-sync tick downloads nothing (#5661).
   */
  private lastRemote: FileMetadata | null = null;
  /** A remote .db that detectConflict downloaded and found changed: the next pull uses it. */
  private prefetched: { path: string; hash: string; meta: FileMetadata } | null = null;
  /** The config the backend was set up with, to tell whether a lock's upload went to it too. */
  private configKey: string | null = null;
  /** The last configure() failed, so lastError is its message. */
  private configureFailed = false;
  /** The push or pull that is running. */
  private running: Promise<void> | null = null;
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
    this.configKey = JSON.stringify(config);
    this.lastSyncHash = null;
    this.lastRemote = null;
    await this.dropPrefetched();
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

  /**
   * Push the local vault to the remote backend.
   *
   * 1. Hash the local .db file
   * 2. Compare with lastSyncHash — skip if identical
   * 3. Upload .db and .salt files
   * 4. Update lastSyncHash and status
   */
  async push(vaultPath: string): Promise<void> {
    await this.lockPush;
    return this.track(this.pushNow(vaultPath));
  }

  private async pushNow(vaultPath: string): Promise<void> {
    if (!this.backend) {
      throw new Error('No sync backend configured');
    }

    // vaultPath already includes the .db extension
    const dbPath = vaultPath;
    const saltPath = vaultPath + VAULT_SALT_EXTENSION;

    this.setStatusSyncing('push');

    try {
      // Hash the local vault database
      const localHash = await this.calculateFileHash(dbPath);

      // Skip if nothing changed since last sync
      if (localHash === this.lastSyncHash) {
        this.setStatusDone(null);
        return;
      }

      // Each pushed copy carries a higher sync generation, so a pull can tell an older
      // copy put back in the sync location from a newer one (#5611).
      await this.vault().bumpGenerationIfOpen(dbPath);
      const pushedHash = await this.calculateFileHash(dbPath);

      const remoteDbName = path.basename(dbPath);
      const remoteSaltName = path.basename(saltPath);

      // Upload the .db, and the .salt if the vault has one: a hardware-key (passwordless)
      // vault has none, and every push used to fail on it with ENOENT (#5885).
      await this.backend.upload(dbPath, remoteDbName);
      if (await fileExists(saltPath)) {
        await this.backend.upload(saltPath, remoteSaltName);
      }

      this.lastSyncHash = pushedHash;
      this.lastRemote = await this.backend.getRemoteMetadata(remoteDbName).catch(() => null);
      await this.dropPrefetched();
      this.setStatusDone(null);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.setStatusDone(message);
      throw err;
    }
  }

  /**
   * Pull the remote vault to local.
   *
   * 1. Get remote metadata
   * 2. Compare with local hash
   * 3. If different: download .db and .salt to temp files, check them and swap them in
   *    (`verifyAndSwap`: opens with this vault's password, same vault, not older; the old
   *    files are kept as .bak and put back if the new one won't open, #5611)
   * 4. Update lastSyncHash
   */
  async pull(vaultPath: string): Promise<void> {
    await this.lockPush;
    return this.track(this.pullNow(vaultPath));
  }

  private async pullNow(vaultPath: string): Promise<void> {
    if (!this.backend) {
      throw new Error('No sync backend configured');
    }

    // vaultPath already includes the .db extension
    const dbPath = vaultPath;
    const saltPath = vaultPath + VAULT_SALT_EXTENSION;

    this.setStatusSyncing('pull');

    try {
      const remoteDbName = path.basename(dbPath);
      const remoteSaltName = path.basename(saltPath);

      // Check if remote file exists
      const remoteMeta = await this.backend.getRemoteMetadata(remoteDbName);
      if (!remoteMeta) {
        this.setStatusDone(null);
        return; // Nothing to pull
      }

      // A pull checks the download with the vault's master password (#5611). Say so before
      // downloading anything when there is none (#5885).
      const vault = this.vault();
      if (!vault.passwordFor(dbPath) && !(await fileExists(saltPath))) {
        throw new Error(NO_PASSWORD_PULL);
      }

      // Download to temp files first
      const dir = path.dirname(dbPath);
      const stamp = Date.now();
      const tmpDb = path.join(dir, `.sync_tmp_${stamp}${VAULT_FILE_EXTENSION}`);
      const tmpSalt = path.join(dir, `.sync_tmp_${stamp}${VAULT_SALT_EXTENSION}`);

      try {
        // detectConflict may have just downloaded this very file: use it rather than fetch
        // it a second time (#5661).
        const prefetched = this.takePrefetched(remoteMeta);
        let remoteHash: string;
        if (prefetched) {
          await fs.rename(prefetched.path, tmpDb);
          remoteHash = prefetched.hash;
        } else {
          this.downloads++;
          await this.backend.download(remoteDbName, tmpDb);
          remoteHash = await this.calculateFileHash(tmpDb);
        }

        // Skip if identical to what we already have
        if (this.lastSyncHash && remoteHash === this.lastSyncHash) {
          await fs.unlink(tmpDb).catch(() => {});
          this.lastRemote = remoteMeta;
          this.setStatusDone(null);
          return;
        }
        // The synced copy's salt, if it has one (a copy without one won't open with the
        // password, and the check below says so).
        if (await this.backend.getRemoteMetadata(remoteSaltName)) {
          await this.backend.download(remoteSaltName, tmpSalt);
        }

        // Never delete the local vault for a file nobody checked: it must open with this
        // vault's password, be this vault and not be older (#5611).
        await verifyAndSwap(vault, { dbPath, saltPath, tmpDb, tmpSalt });

        this.lastSyncHash = remoteHash;
        this.lastRemote = remoteMeta;
        this.setStatusDone(null);
      } catch (err) {
        // Clean up temp files on error
        await fs.unlink(tmpDb).catch(() => {});
        await fs.unlink(tmpSalt).catch(() => {});
        throw err;
      } finally {
        vault.forget?.();
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.setStatusDone(message);
      throw err;
    }
  }

  /** Remember the running push or pull, so the upload after a lock can wait for it. */
  private async track(work: Promise<void>): Promise<void> {
    this.running = work;
    try {
      await work;
    } finally {
      if (this.running === work) this.running = null;
    }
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

    await this.vault().bumpGenerationIfOpen(vaultPath);
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nexus-sync-'));
    try {
      const dbName = path.basename(vaultPath);
      await fs.copyFile(vaultPath, path.join(dir, dbName));
      let saltName: string | null = null;
      if (await fileExists(vaultPath + VAULT_SALT_EXTENSION)) {
        saltName = dbName + VAULT_SALT_EXTENSION;
        await fs.copyFile(vaultPath + VAULT_SALT_EXTENSION, path.join(dir, saltName));
      }
      return { config, knownHosts, dir, dbName, saltName };
    } catch (err) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }

  /** Throw away a copy that won't be uploaded. */
  async discardLockPush(prepared: LockPush): Promise<void> {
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
    const { config, knownHosts, dir, dbName, saltName } = prepared;
    let backend: SyncBackend | null = null;
    let stopped = false;
    const step = async <T>(work: () => Promise<T>): Promise<T> => {
      if (stopped) throw new Error('stopped');
      return work();
    };

    await previous;
    this.setStatusSyncing('push');
    try {
      const upload = async (): Promise<void> => {
        // A push that was already running may still be writing the same remote file.
        await this.running?.catch(() => {});
        const own = await step(async () => (backend = this.createBackend(config.type)));
        await step(() => own.connect(config, { knownHosts }));
        await step(() => own.upload(path.join(dir, dbName), dbName));
        if (saltName) await step(() => own.upload(path.join(dir, saltName), saltName));

        const meta = await step(() => own.getRemoteMetadata(dbName).catch(() => null));
        // The next push needn't send the same file again, if it goes to the same place.
        if (this.configKey === JSON.stringify(config)) {
          this.lastSyncHash = await this.calculateFileHash(path.join(dir, dbName));
          this.lastRemote = meta;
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
      this.setStatusDone(null);
      this.reportLockPush(null);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.setStatusDone(message);
      this.reportLockPush(message);
    } finally {
      stopped = true;
      await (backend as SyncBackend | null)?.disconnect().catch(() => {});
      await this.discardLockPush(prepared);
    }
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

  /**
   * Detect if there's a conflict between local and remote vaults.
   *
   * Returns:
   *  - 'none'        — both match the last sync hash (no changes)
   *  - 'local_only'  — only local has changed
   *  - 'remote_only' — only remote has changed
   *  - 'conflict'    — both local and remote have diverged
   */
  async detectConflict(
    vaultPath: string
  ): Promise<'none' | 'local_only' | 'remote_only' | 'conflict'> {
    await this.lockPush;
    if (!this.backend) {
      throw new Error('No sync backend configured');
    }

    // vaultPath already includes the .db extension
    const dbPath = vaultPath;
    const remoteDbName = path.basename(dbPath);

    // Calculate local hash
    let localHash: string;
    try {
      localHash = await this.calculateFileHash(dbPath);
    } catch {
      // Local file doesn't exist — treat remote as the only source
      return 'remote_only';
    }

    // Get remote metadata (we use last modified as a proxy since we can't hash remote directly)
    const remoteMeta = await this.backend.getRemoteMetadata(remoteDbName);
    if (!remoteMeta) {
      // No remote file — only local exists
      return 'local_only';
    }

    // If we've never synced, we can't know who changed — treat as conflict
    if (!this.lastSyncHash) {
      // If local exists and remote exists but we have no baseline, it's a conflict
      return 'conflict';
    }

    const localChanged = localHash !== this.lastSyncHash;

    // The remote is unchanged while its listing matches the one from the last sync: no
    // download (#5661). Otherwise download it once and hash it; if it did change, the pull
    // that follows reuses this download.
    let remoteChanged = false;
    if (!sameRemoteFile(this.lastRemote, remoteMeta)) {
      await this.dropPrefetched();
      const tmpPath = path.join(
        path.dirname(dbPath),
        `.sync_conflict_check_${Date.now()}${VAULT_FILE_EXTENSION}`
      );
      let keep = false;
      try {
        this.downloads++;
        await this.backend.download(remoteDbName, tmpPath);
        const remoteHash = await this.calculateFileHash(tmpPath);
        remoteChanged = remoteHash !== this.lastSyncHash;
        if (!remoteChanged) {
          // Same bytes under a new listing (re-uploaded, touched): remember the new listing.
          this.lastRemote = remoteMeta;
        } else if (!localChanged) {
          this.prefetched = { path: tmpPath, hash: remoteHash, meta: remoteMeta };
          keep = true;
        }
      } finally {
        if (!keep) await fs.unlink(tmpPath).catch(() => {});
      }
    }

    if (localChanged && remoteChanged) return 'conflict';
    if (localChanged) return 'local_only';
    if (remoteChanged) return 'remote_only';
    return 'none';
  }

  /**
   * Start auto-sync on a recurring timer.
   */
  startAutoSync(vaultPath: string, intervalSeconds: number): void {
    this.stopAutoSync();

    if (intervalSeconds <= 0) {
      return; // Manual-only mode
    }

    this.syncTimer = setInterval(async () => {
      if (this.status.syncing) {
        return; // Don't overlap syncs
      }

      try {
        const conflict = await this.detectConflict(vaultPath);

        switch (conflict) {
          case 'none':
            // Nothing to do
            break;
          case 'local_only':
            await this.push(vaultPath);
            break;
          case 'remote_only':
            await this.pull(vaultPath);
            break;
          case 'conflict':
            // Don't auto-resolve conflicts — surface error to the user
            this.status = {
              ...this.status,
              lastError: 'Sync conflict detected — both local and remote vaults have changed. Please resolve manually.',
            };
            this.emitStatus();
            break;
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        this.status = { ...this.status, lastError: message };
        this.emitStatus();
      }
    }, intervalSeconds * 1000);
  }

  /**
   * Stop the auto-sync timer.
   */
  stopAutoSync(): void {
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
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
    this.stopAutoSync();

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
    this.lastSyncHash = null;
    this.lastRemote = null;
    await this.dropPrefetched();
    this.status = { syncing: false, lastSyncAt: null, lastError: null, direction: 'idle' };
    this.emitStatus();
  }

  // --- Private helpers ---

  /** The prefetched download if it is still the file `meta` describes (and forget it). */
  private takePrefetched(meta: FileMetadata): { path: string; hash: string } | null {
    const p = this.prefetched;
    this.prefetched = null;
    if (p && sameRemoteFile(p.meta, meta)) return p;
    if (p) void fs.unlink(p.path).catch(() => {});
    return null;
  }

  private async dropPrefetched(): Promise<void> {
    const p = this.prefetched;
    this.prefetched = null;
    if (p) await fs.unlink(p.path).catch(() => {});
  }

  private lastDirection: 'push' | 'pull' | 'idle' = 'idle';

  private setStatusSyncing(direction: 'push' | 'pull'): void {
    this.status = { ...this.status, syncing: true, direction, lastError: null };
    this.lastDirection = direction;
    this.emitStatus({ state: 'syncing' });
  }

  private setStatusDone(error: string | null): void {
    const finishedDirection = this.lastDirection === 'idle' ? 'push' : this.lastDirection;
    const now = new Date().toISOString();
    this.status = {
      syncing: false,
      lastSyncAt: error ? this.status.lastSyncAt : now,
      lastError: error,
      direction: 'idle',
    };
    // Build a history event so the renderer can append it to its log
    const event = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      timestamp: now,
      direction: finishedDirection,
      outcome: error ? ('error' as const) : ('success' as const),
      details: error ?? `${finishedDirection === 'push' ? 'Pushed' : 'Pulled'} vault to remote`,
    };
    this.emitStatus({ state: error ? 'error' : 'synced', event });
    this.lastDirection = 'idle';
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
