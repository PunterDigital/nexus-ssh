// ============================================================
// Nexus SSH Client — Vault Engine
// Manages the encrypted SQLCipher database lifecycle:
// create, unlock, lock, destroy.
// ============================================================

import { timingSafeEqual } from 'crypto';
import { promises as fs } from 'fs';
const { Database, OPEN_READONLY } = require('@journeyapps/sqlcipher');
// eslint-disable-next-line @typescript-eslint/no-redeclare -- type alias for the runtime class
type Database = InstanceType<typeof Database>;
import {
  SQLCIPHER_PAGE_SIZE,
  SCHEMA_VERSION,
  ARGON2_OPS_LIMIT,
  ARGON2_MEM_LIMIT,
} from '../../shared/constants';
import { VAULT_SCHEMA } from './schema';
import { runMigrations } from './migrations';
import { readContent, type VaultContent } from './content-digest';
import { parseRecord, type SyncRecord, type VaultFileInfo } from '../sync/sync-record';
import type { SyncHistoryEvent } from '../../shared/types';
import type { SecurityEvent } from '../../shared/security-events';
import { addEvents, readEvents } from './security-events';
import type { VaultFileCrypto } from './password-change';
import {
  initSodium,
  generateSalt,
  deriveKey,
  warmKdfWorker,
  zeroBuffer,
} from '../kdf';

// ---------------------------------------------------------------------------
// Helpers — wrap SQLCipher's callback-based API in Promises
// ---------------------------------------------------------------------------

function dbRun(db: Database, sql: string, params: unknown[] = []): Promise<void> {
  return new Promise((resolve, reject) => {
    db.run(sql, params, (err: Error | null) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

function dbGet<T = unknown>(db: Database, sql: string, params: unknown[] = []): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err: Error | null, row: T) => {
      if (err) reject(err);
      else resolve(row);
    });
  });
}

function dbAll(db: Database, sql: string): Promise<Array<Record<string, unknown>>> {
  return new Promise((resolve, reject) => {
    db.all(sql, [], (err: Error | null, rows: Array<Record<string, unknown>>) => {
      if (err) reject(err);
      else resolve(rows ?? []);
    });
  });
}

/** The vault's salt, or null for one without a master password. */
const readSalt = (saltPath: string) => fs.readFile(saltPath, 'utf-8').catch(() => null);

function dbExec(db: Database, sql: string): Promise<void> {
  return new Promise((resolve, reject) => {
    db.exec(sql, (err: Error | null) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

function openDatabase(filePath: string): Promise<Database> {
  return new Promise((resolve, reject) => {
    const db = new Database(filePath, (err: Error | null) => {
      if (err) reject(err);
      else resolve(db);
    });
  });
}

function openDatabaseReadOnly(filePath: string): Promise<Database> {
  return new Promise((resolve, reject) => {
    const db = new Database(filePath, OPEN_READONLY, (err: Error | null) => {
      if (err) reject(err);
      else resolve(db);
    });
  });
}

/** app_meta key counting pushes, so a pull can refuse an older copy (#5611). */
const SYNC_GENERATION_KEY = 'sync_generation';
/** app_meta key with the marks of the last syncs (sync-record.ts, #7510). */
const SYNC_RECORD_KEY = 'sync_record';
/** app_meta key with the latest sync events, newest first (#7444). */
const SYNC_HISTORY_KEY = 'sync_history';
const SYNC_HISTORY_LENGTH = 20;

async function readMeta(db: Database, key: string): Promise<string | null> {
  const row = await dbGet<{ value: string }>(db, `SELECT value FROM app_meta WHERE key = ?`, [key]);
  return row?.value ?? null;
}

function writeMeta(db: Database, key: string, value: string): Promise<void> {
  return dbRun(db, `INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)`, [key, value]);
}

/** The identity, sync generation and sync marks stored in a vault's app_meta (#5611). */
async function readSyncInfo(db: Database): Promise<VaultFileInfo> {
  const generation = Number.parseInt((await readMeta(db, SYNC_GENERATION_KEY)) ?? '0', 10);
  return {
    createdAt: await readMeta(db, 'created_at'),
    generation: Number.isFinite(generation) && generation > 0 ? generation : 0,
    record: parseRecord(await readMeta(db, SYNC_RECORD_KEY)),
  };
}

/** What belongs to this device and not to the synced data: its sync settings, history and events. */
export interface DeviceSyncState {
  settings: Record<string, unknown> | null;
  history: string | null;
  securityEvents: SecurityEvent[];
}

/** What a downloaded copy gets before it replaces the vault. */
export interface PulledState {
  record: SyncRecord;
  generation: number;
  device: DeviceSyncState;
}

async function writeSyncRecord(db: Database, record: SyncRecord, generation: number): Promise<void> {
  await writeMeta(db, SYNC_GENERATION_KEY, String(generation));
  await writeMeta(db, SYNC_RECORD_KEY, JSON.stringify(record));
}

async function writeDeviceSyncState(
  db: Database,
  { settings, history, securityEvents }: DeviceSyncState,
): Promise<void> {
  if (settings) {
    const columns = Object.keys(settings);
    await dbRun(db, `DELETE FROM sync_state`);
    await dbRun(
      db,
      `INSERT INTO sync_state (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
      Object.values(settings),
    );
  }
  await writeMeta(db, SYNC_HISTORY_KEY, history ?? '[]');
  await dbRun(db, `DELETE FROM security_events`);
  await addEvents((sql, params) => dbRun(db, sql, params), securityEvents);
}

function closeDatabase(db: Database): Promise<void> {
  return new Promise((resolve, reject) => {
    db.close((err: Error | null) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

// ---------------------------------------------------------------------------
// VaultEngine
// ---------------------------------------------------------------------------

/** A copy of a password-derived vault key and the salt it came from (base64). */
export interface HeldKey {
  key: Buffer;
  salt: string;
}

/** A lock was asked for while a vault was being opened: the vault stays locked (#7436). */
export class LockedWhileOpeningError extends Error {
  constructor() {
    super('The vault was locked before it finished opening. Unlock it again.');
    this.name = 'LockedWhileOpeningError';
  }
}

class VaultEngine implements VaultFileCrypto {
  private db: Database | null = null;
  /** Resolves once the file of the vault that was locked last is closed. */
  private closing: Promise<void> = Promise.resolve();
  private dbKey: Buffer | null = null;
  private vaultPath: string | null = null;
  /**
   * Cached master password (kept in memory only, zeroed on lock). Needed so
   * sync operations can reopen the vault after replacing the .db file on
   * Windows where open handles hold an exclusive lock.
   */
  private cachedPassword: string | null = null;
  /**
   * The salt the open vault's key was derived from (base64 of its bytes), or null when the
   * key didn't come from the password here (hardware key, PIN). Lets a sync pull of a file
   * with the same salt reuse the key instead of running Argon2id again (#5661).
   */
  private keySalt: string | null = null;
  private unlockListeners: Array<() => void> = [];
  /**
   * How often a lock was asked for (Lock button, idle, sleep, screen lock, window closed).
   * Anything that closes and reopens the vault by itself (a sync pull, a password change), or
   * is still opening it, compares this and leaves the vault locked if it moved (#7436).
   */
  private lockRequestCount = 0;

  /** Run `listener` every time a vault is opened (create, password, PIN or hardware-key unlock). */
  onUnlocked(listener: () => void): () => void {
    this.unlockListeners.push(listener);
    return () => {
      this.unlockListeners = this.unlockListeners.filter((l) => l !== listener);
    };
  }

  private notifyUnlocked(): void {
    for (const listener of this.unlockListeners) {
      try {
        listener();
      } catch {
        // A listener must never break unlocking
      }
    }
  }

  // -----------------------------------------------------------------------
  // Create a brand-new vault
  // -----------------------------------------------------------------------
  async create(vaultPath: string, password: string): Promise<void> {
    const lockMark = this.lockRequestCount;
    await initSodium();

    // 1. Generate and persist salt
    const salt = generateSalt();
    const saltPath = vaultPath + '.salt';
    await fs.writeFile(saltPath, salt.toString('base64'), 'utf-8');

    // 2. Derive encryption key
    const key = await deriveKey(password, salt);
    const hexKey = key.toString('hex');

    // 3. Open database and apply SQLCipher pragmas
    const db = await openDatabase(vaultPath);

    try {
      await dbRun(db, `PRAGMA key = "x'${hexKey}'";`);
      await dbRun(db, `PRAGMA cipher_page_size = ${SQLCIPHER_PAGE_SIZE};`);
      await dbRun(db, `PRAGMA kdf_iter = 0;`);
      await dbRun(db, `PRAGMA foreign_keys = ON;`);

      // 4. Create schema
      await dbExec(db, VAULT_SCHEMA);

      // 5. Seed app_meta
      const now = new Date().toISOString();
      await dbRun(db, `INSERT INTO app_meta (key, value) VALUES (?, ?)`, [
        'schema_version',
        String(SCHEMA_VERSION),
      ]);
      await dbRun(db, `INSERT INTO app_meta (key, value) VALUES (?, ?)`, [
        'created_at',
        now,
      ]);
      await dbRun(db, `INSERT INTO app_meta (key, value) VALUES (?, ?)`, [
        'updated_at',
        now,
      ]);
      await dbRun(db, `INSERT INTO app_meta (key, value) VALUES (?, ?)`, [
        'argon2_ops_limit',
        String(ARGON2_OPS_LIMIT),
      ]);
      await dbRun(db, `INSERT INTO app_meta (key, value) VALUES (?, ?)`, [
        'argon2_mem_limit',
        String(ARGON2_MEM_LIMIT),
      ]);
    } catch (err) {
      // Clean up on failure
      zeroBuffer(key);
      await closeDatabase(db).catch(() => {});
      throw err;
    }

    // 6. Store state
    await this.refuseIfLockRequested(lockMark, db, key);
    this.db = db;
    this.dbKey = key;
    this.vaultPath = vaultPath;
    this.cachedPassword = password;
    this.keySalt = salt.toString('base64');

    this.notifyUnlocked();
  }

  // -----------------------------------------------------------------------
  // Create a brand-new vault using a raw 32-byte DEK (no password, no
  // Argon2id, no .salt file). Used by the hardware-key passwordless path.
  // The caller is responsible for wrapping the DEK with the hardware key
  // and persisting the wrapped form (see hardware-key manager).
  // -----------------------------------------------------------------------
  async createWithKey(vaultPath: string, dbKey: Buffer): Promise<void> {
    const lockMark = this.lockRequestCount;
    await initSodium();

    if (dbKey.length !== 32) {
      throw new Error('DB key must be 32 bytes');
    }

    const hexKey = dbKey.toString('hex');
    const db = await openDatabase(vaultPath);

    try {
      await dbRun(db, `PRAGMA key = "x'${hexKey}'";`);
      await dbRun(db, `PRAGMA cipher_page_size = ${SQLCIPHER_PAGE_SIZE};`);
      await dbRun(db, `PRAGMA kdf_iter = 0;`);
      await dbRun(db, `PRAGMA foreign_keys = ON;`);

      await dbExec(db, VAULT_SCHEMA);

      const now = new Date().toISOString();
      await dbRun(db, `INSERT INTO app_meta (key, value) VALUES (?, ?)`, [
        'schema_version',
        String(SCHEMA_VERSION),
      ]);
      await dbRun(db, `INSERT INTO app_meta (key, value) VALUES (?, ?)`, [
        'created_at',
        now,
      ]);
      await dbRun(db, `INSERT INTO app_meta (key, value) VALUES (?, ?)`, [
        'updated_at',
        now,
      ]);
      await dbRun(db, `INSERT INTO app_meta (key, value) VALUES (?, ?)`, [
        'kdf',
        'raw',
      ]);
    } catch (err) {
      await closeDatabase(db).catch(() => {});
      throw err;
    }

    await this.refuseIfLockRequested(lockMark, db);
    this.db = db;
    this.dbKey = Buffer.from(dbKey);
    this.vaultPath = vaultPath;
    this.keySalt = null;
    this.cachedPassword = null;

    this.notifyUnlocked();
  }

  // -----------------------------------------------------------------------
  // Unlock with a raw 32-byte DEK. Used by the hardware-key path after
  // unwrapping the DEK from the encrypted .hwkey blob, and by PIN unlock,
  // which also hands back the master password so sync can reopen the vault.
  // -----------------------------------------------------------------------
  async unlockWithKey(
    vaultPath: string,
    dbKey: Buffer,
    options: { password?: string | null; wrongKeyMessage?: string } = {},
  ): Promise<void> {
    const lockMark = this.lockRequestCount;
    await initSodium();

    if (dbKey.length !== 32) {
      throw new Error('DB key must be 32 bytes');
    }

    const hexKey = dbKey.toString('hex');
    const db = await openDatabase(vaultPath);

    try {
      await dbRun(db, `PRAGMA key = "x'${hexKey}'";`);
      await dbRun(db, `PRAGMA cipher_page_size = ${SQLCIPHER_PAGE_SIZE};`);
      await dbRun(db, `PRAGMA kdf_iter = 0;`);
      await dbRun(db, `PRAGMA foreign_keys = ON;`);

      await dbGet(db, `SELECT count(*) AS cnt FROM hosts;`);

      await runMigrations(db);
    } catch (err: unknown) {
      await closeDatabase(db).catch(() => {});

      const message = err instanceof Error ? err.message : String(err);
      if (
        message.includes('SQLITE_NOTADB') ||
        message.includes('file is not a database') ||
        message.includes('not a database')
      ) {
        throw new Error(
          options.wrongKeyMessage ??
            'Hardware key did not unlock the vault. The credential may have been re-enrolled or the vault was created with a different key.',
        );
      }
      throw err;
    }

    await this.refuseIfLockRequested(lockMark, db);
    this.db = db;
    this.dbKey = Buffer.from(dbKey);
    this.vaultPath = vaultPath;
    this.keySalt = null;
    this.cachedPassword = options.password ?? null;

    this.notifyUnlocked();
  }

  // -----------------------------------------------------------------------
  // Unlock an existing vault. A caller that closed the vault itself and now reopens it passes
  // the lockRequests() it read before closing, so a lock asked for in between wins (#7436).
  // -----------------------------------------------------------------------
  async unlock(
    vaultPath: string,
    password: string,
    reuse?: HeldKey | null,
    lockMark: number = this.lockRequestCount,
  ): Promise<void> {
    if (lockMark !== this.lockRequestCount) throw new LockedWhileOpeningError();
    await initSodium();

    // 1. Read salt
    const saltPath = vaultPath + '.salt';
    const saltBase64 = await fs.readFile(saltPath, 'utf-8');
    const salt = Buffer.from(saltBase64, 'base64');
    const keySalt = salt.toString('base64');

    // 2. Derive key, unless the caller still holds the key for this very salt (a sync pull
    //    reopening the vault it just closed, #5661). A wrong key still fails below.
    const key =
      reuse && reuse.salt === keySalt ? Buffer.from(reuse.key) : await deriveKey(password, salt);
    const hexKey = key.toString('hex');

    // 3. Open and configure
    const db = await openDatabase(vaultPath);

    try {
      await dbRun(db, `PRAGMA key = "x'${hexKey}'";`);
      await dbRun(db, `PRAGMA cipher_page_size = ${SQLCIPHER_PAGE_SIZE};`);
      await dbRun(db, `PRAGMA kdf_iter = 0;`);
      await dbRun(db, `PRAGMA foreign_keys = ON;`);

      // 4. Verify the key is correct by reading a table
      await dbGet(db, `SELECT count(*) AS cnt FROM hosts;`);

      // 4a. Run lightweight schema migrations for older vaults
      await runMigrations(db);
    } catch (err: unknown) {
      zeroBuffer(key);
      await closeDatabase(db).catch(() => {});

      // SQLCipher returns SQLITE_NOTADB (26) when the key is wrong
      const message =
        err instanceof Error ? err.message : String(err);
      if (
        message.includes('SQLITE_NOTADB') ||
        message.includes('file is not a database') ||
        message.includes('not a database')
      ) {
        throw new Error('Wrong password');
      }
      throw err;
    }

    // 5. Store state
    await this.refuseIfLockRequested(lockMark, db, key);
    this.db = db;
    this.dbKey = key;
    this.vaultPath = vaultPath;
    this.cachedPassword = password;
    this.keySalt = keySalt;

    this.notifyUnlocked();
  }

  // -----------------------------------------------------------------------
  // Lock — close DB and zero key material
  // -----------------------------------------------------------------------

  /** Lock because the user or the system asked for it. Works while the vault is being opened too. */
  requestLock(): void {
    this.lockRequestCount++;
    this.lock();
  }

  /** The number of locks asked for so far. */
  lockRequests(): number {
    return this.lockRequestCount;
  }

  /** The last step before a vault counts as open: close it again if a lock came in meanwhile. */
  private async refuseIfLockRequested(lockMark: number, db: Database, key?: Buffer): Promise<void> {
    if (lockMark === this.lockRequestCount) return;
    if (key) zeroBuffer(key);
    await closeDatabase(db).catch(() => {});
    throw new LockedWhileOpeningError();
  }

  /** Close the vault. The app itself uses this to reopen it; a lock goes through requestLock(). */
  lock(): void {
    // The next unlock will need Argon2id: have its worker ready (#5661).
    if (this.db) warmKdfWorker();
    if (this.db) {
      this.closing = closeDatabase(this.db).catch(() => {});
      this.db = null;
    }

    this.cachedPassword = null;
    this.keySalt = null;

    if (this.dbKey) {
      zeroBuffer(this.dbKey);
      this.dbKey = null;
    }

    this.vaultPath = null;
  }

  /**
   * Lock, but hand back a copy of the key and its salt so the same vault can be reopened
   * without Argon2id (`unlock(path, password, held)`). The caller must zero `held.key`.
   * Null when the key didn't come from a password and salt.
   */
  lockKeepingKey(): HeldKey | null {
    const held =
      this.dbKey && this.keySalt ? { key: Buffer.from(this.dbKey), salt: this.keySalt } : null;
    this.lock();
    return held;
  }

  // -----------------------------------------------------------------------
  // Changing the master password (password-change.ts, #7449)
  // -----------------------------------------------------------------------

  /** Whether `password` is the open vault's master password. */
  async isPassword(password: string): Promise<boolean> {
    const open = this.dbKey;
    const salt = await readSalt(`${this.vaultPath}.salt`);
    if (!open || !salt) return false;
    const key = await this.deriveKey(password, Buffer.from(salt, 'base64'));
    try {
      return this.dbKey === open && timingSafeEqual(key, open);
    } finally {
      zeroBuffer(key);
    }
  }

  /** Close the vault and wait until its file is whole and closed. The caller must zero the key. */
  async closeWithKey(): Promise<Buffer> {
    const db = this.getDb();
    await dbRun(db, `PRAGMA wal_checkpoint(TRUNCATE);`);
    if (this.db !== db || !this.dbKey) throw new Error('Vault is locked');
    const key = Buffer.from(this.dbKey);
    this.lock();
    await this.closing;
    return key;
  }

  async deriveKey(password: string, salt: Buffer): Promise<Buffer> {
    await initSodium();
    return deriveKey(password, salt);
  }

  private async openFile(dbPath: string, key: Buffer): Promise<Database> {
    const db = await openDatabase(dbPath);
    try {
      await dbRun(db, `PRAGMA key = "x'${key.toString('hex')}'";`);
      await dbRun(db, `PRAGMA cipher_page_size = ${SQLCIPHER_PAGE_SIZE};`);
      await dbRun(db, `PRAGMA kdf_iter = 0;`);
      await dbGet(db, `SELECT count(*) AS cnt FROM hosts;`);
      return db;
    } catch (err) {
      await closeDatabase(db).catch(() => {});
      throw err;
    }
  }

  async opensWith(dbPath: string, key: Buffer): Promise<boolean> {
    let db: Database | null = null;
    try {
      db = await this.openFile(dbPath, key);
      // Reads every page, and SQLCipher checks each one.
      const rows = await dbAll(db, `PRAGMA integrity_check;`);
      return rows.length === 1 && Object.values(rows[0])[0] === 'ok';
    } catch {
      return false;
    } finally {
      if (db) await closeDatabase(db).catch(() => {});
    }
  }

  async rekeyFile(dbPath: string, oldKey: Buffer, newKey: Buffer): Promise<void> {
    const digestOf = async (db: Database) => (await readContent((sql) => dbAll(db, sql), null)).digest;
    const before = await this.openFile(dbPath, oldKey);
    let digest: string;
    try {
      digest = await digestOf(before);
      await dbRun(before, `PRAGMA rekey = "x'${newKey.toString('hex')}'";`);
    } finally {
      await closeDatabase(before);
    }
    if (!(await this.opensWith(dbPath, newKey))) throw new Error("The copy didn't open with the new password.");
    const after = await this.openFile(dbPath, newKey);
    try {
      if ((await digestOf(after)) !== digest) throw new Error("The copy doesn't hold the same as the vault.");
    } finally {
      await closeDatabase(after);
    }
  }

  // -----------------------------------------------------------------------
  // State queries
  // -----------------------------------------------------------------------
  isUnlocked(): boolean {
    return this.db !== null;
  }

  getDb(): Database {
    if (!this.db) {
      throw new Error('Vault is locked');
    }
    return this.db;
  }

  getVaultPath(): string | null {
    return this.vaultPath;
  }

  getDbKey(): Buffer | null {
    return this.dbKey;
  }

  /**
   * Return the master password used to unlock the current vault.
   * Kept in memory for sync operations that need to re-open the vault
   * after replacing the .db file on disk. Cleared on lock.
   */
  getCurrentPassword(): string | null {
    return this.cachedPassword;
  }

  // -----------------------------------------------------------------------
  // Sync checks (#5611)
  // -----------------------------------------------------------------------

  /** The open vault's identity and sync generation. */
  async readSyncInfo(): Promise<VaultFileInfo> {
    return readSyncInfo(this.getDb());
  }

  /** A digest of what the user keeps in the open vault, to see later if it changed (#7510). */
  async readContent(): Promise<VaultContent> {
    const db = this.getDb();
    return readContent((sql) => dbAll(db, sql), await readSalt(`${this.vaultPath}.salt`));
  }

  /** Keep the sync marks; the copy that is uploaded next carries them and the generation. */
  async writeSyncRecord(record: SyncRecord, generation: number): Promise<void> {
    await writeSyncRecord(this.getDb(), record, generation);
  }

  async readSyncHistory(): Promise<SyncHistoryEvent[]> {
    try {
      const events = JSON.parse((await readMeta(this.getDb(), SYNC_HISTORY_KEY)) ?? '[]');
      return Array.isArray(events) ? events : [];
    } catch {
      return [];
    }
  }

  /** Add sync events (oldest first) to the vault's history (#7444). */
  async addSyncHistory(events: SyncHistoryEvent[]): Promise<void> {
    const db = this.getDb();
    const all = [...[...events].reverse(), ...(await this.readSyncHistory())];
    await writeMeta(db, SYNC_HISTORY_KEY, JSON.stringify(all.slice(0, SYNC_HISTORY_LENGTH)));
  }

  /** A pull replaces the whole file, but this device keeps its own sync settings and history. */
  async readDeviceSyncState(): Promise<DeviceSyncState> {
    const db = this.getDb();
    return {
      settings: (await dbGet<Record<string, unknown>>(db, `SELECT * FROM sync_state LIMIT 1`)) ?? null,
      history: await readMeta(db, SYNC_HISTORY_KEY),
      securityEvents: await this.listSecurityEvents(),
    };
  }

  /**
   * Make a downloaded copy this device's: its own sync settings, history and events, and the marks
   * of this sync. Done before the copy replaces the vault, so nothing is left to do afterwards (#9073).
   */
  async prepareFile(
    dbPath: string,
    saltPath: string,
    password: string,
    { record, generation, device }: PulledState,
  ): Promise<void> {
    await initSodium();
    const key = await this.keyForFile(saltPath, password);
    const hexKey = key.toString('hex');
    zeroBuffer(key);
    const db = await openDatabase(dbPath);
    try {
      await dbRun(db, `PRAGMA key = "x'${hexKey}'";`);
      await dbRun(db, `PRAGMA cipher_page_size = ${SQLCIPHER_PAGE_SIZE};`);
      await dbRun(db, `PRAGMA kdf_iter = 0;`);
      // A copy made by an older version may miss a table.
      await runMigrations(db);
      await writeSyncRecord(db, record, generation);
      await writeDeviceSyncState(db, device);
    } finally {
      await closeDatabase(db);
    }
  }

  /** Security events, oldest first (#7484). */
  async listSecurityEvents(): Promise<SecurityEvent[]> {
    const db = this.getDb();
    return readEvents((sql) => dbAll(db, sql));
  }

  async addSecurityEvents(events: readonly SecurityEvent[]): Promise<void> {
    const db = this.getDb();
    await addEvents((sql, params) => dbRun(db, sql, params), events);
  }

  /**
   * Open another vault file read-only with `password` (and its own salt) and read its sync info
   * and a digest of its content, without touching the open vault. Without a password (a vault
   * that opens with a hardware key) the open vault's own key is tried. Throws if the file doesn't open.
   */
  async inspectFile(
    dbPath: string,
    saltPath: string,
    password: string | null,
  ): Promise<VaultFileInfo & { digest: string }> {
    await initSodium();
    const key = await this.keyForFile(saltPath, password);
    const hexKey = key.toString('hex');
    zeroBuffer(key);
    const db = await openDatabaseReadOnly(dbPath);
    try {
      await dbRun(db, `PRAGMA key = "x'${hexKey}'";`);
      await dbRun(db, `PRAGMA cipher_page_size = ${SQLCIPHER_PAGE_SIZE};`);
      await dbRun(db, `PRAGMA kdf_iter = 0;`);
      // Reading a table proves the key (SQLCipher checks every page's HMAC).
      await dbGet(db, `SELECT count(*) AS cnt FROM hosts;`);
      const { digest } = await readContent((sql) => dbAll(db, sql), await readSalt(saltPath));
      return { ...(await readSyncInfo(db)), digest };
    } finally {
      await closeDatabase(db).catch(() => {});
    }
  }

  private async keyForFile(saltPath: string, password: string | null): Promise<Buffer> {
    if (!password) {
      if (!this.dbKey) throw new Error('Vault is locked');
      return Buffer.from(this.dbKey);
    }
    const salt = Buffer.from(await fs.readFile(saltPath, 'utf-8'), 'base64');
    // The usual pull brings the same salt back (it only changes with the password): the open
    // vault's key is then the key, and Argon2id needn't run again (#5661).
    const sameKey =
      this.dbKey !== null &&
      this.keySalt === salt.toString('base64') &&
      this.cachedPassword === password;
    return sameKey ? Buffer.from(this.dbKey!) : deriveKey(password, salt);
  }

  // -----------------------------------------------------------------------
  // Destroy — full cleanup
  // -----------------------------------------------------------------------
  destroy(): void {
    this.lock();
  }
}

// Singleton export
export const vaultEngine = new VaultEngine();
