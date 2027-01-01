// ============================================================
// Nexus SSH Client — Shared Type Definitions
// ============================================================

// --- Enums ---

export type KeyType = 'rsa' | 'ed25519' | 'ecdsa';

/** How a host logs in. */
export type AuthMethod = 'password' | 'identity' | 'key';

export type OSType = 'linux' | 'windows' | 'macos' | 'freebsd' | 'other';

export type SyncBackendType = 'sftp' | 'ftp' | 's3' | 'filesystem' | 'webdav';

export type ConflictResolution = 'ask' | 'keep_local' | 'keep_remote';

export type SyncInterval = 60 | 300 | 900 | 1800 | 0; // 0 = manual only

// --- Vault Schema Types ---

export interface AppMeta {
  key: string;
  value: string;
}

export interface Vault {
  id: string;
  name: string;
  description: string | null;
  icon: string | null;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface Group {
  id: string;
  vault_id: string;
  parent_id: string | null;
  name: string;
  description: string | null;
  icon: string | null;
  sort_order: number;
  default_port: number | null;
  default_username: string | null;
  default_identity_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface Host {
  id: string;
  vault_id: string;
  group_id: string | null;
  label: string;
  hostname: string;
  port: number;
  username: string | null;
  /** Whether a password is saved. The password itself stays in the main process (#7488). */
  has_password: boolean;
  /** Null on hosts saved before #7505: see shared/login-method.ts. */
  auth_method: AuthMethod | null;
  identity_id: string | null;
  key_id: string | null;
  /** SHA-1 methods may be used, for a server that knows nothing newer (#7500). */
  allow_old_algorithms: boolean;
  keepalive_interval: number;
  compression: boolean;
  os_type: OSType | null;
  notes: string | null;
  colour: string | null;
  sort_order: number;
  last_connected: string | null;
  created_at: string;
  updated_at: string;
}

/** A host as the vault has it. Main process only. */
export type StoredHost = Omit<Host, 'has_password'> & { password: string | null };

/** What the window sends to save one. `password`: left out keeps the saved one, null removes it. */
export type HostInput = Omit<
  Host,
  'id' | 'sort_order' | 'last_connected' | 'created_at' | 'updated_at' | 'has_password'
> & { password?: string | null; sort_order?: number };

/** Test Connection: the login of a host as the form has it now, saved or not (#7505). */
export type HostLoginDraft = Pick<
  HostInput,
  'hostname' | 'port' | 'username' | 'password' | 'group_id' | 'auth_method' | 'identity_id' | 'key_id' | 'allow_old_algorithms'
> & {
  /** The saved host, for a password that wasn't changed. */
  hostId?: string;
};

export interface Tag {
  id: string;
  name: string;
  colour: string | null;
}

export interface HostTag {
  host_id: string;
  tag_id: string;
}

export interface Identity {
  id: string;
  vault_id: string;
  name: string;
  username: string | null;
  /** Whether a password is saved. The password itself stays in the main process (#7488). */
  has_password: boolean;
  key_id: string | null;
  created_at: string;
  updated_at: string;
}

/** An identity as the vault has it. Main process only. */
export type StoredIdentity = Omit<Identity, 'has_password'> & { password: string | null };

/** What the window sends to save one; `password` as in HostInput. */
export type IdentityInput = Omit<Identity, 'id' | 'created_at' | 'updated_at' | 'has_password'> & {
  password?: string | null;
};

/** Whose saved password to show. */
export type PasswordOwner = 'host' | 'identity';

export interface SSHKey {
  id: string;
  vault_id: string;
  name: string;
  key_type: KeyType;
  bits: number | null;
  fingerprint: string;
  public_key: string;
  private_key: string;
  passphrase: string | null;
  created_at: string;
  updated_at: string;
}

export interface KnownHost {
  id: string;
  hostname: string;
  port: number;
  key_type: string;
  public_key: string;
  first_seen: string;
  last_seen: string;
  trusted: boolean;
}

export interface Snippet {
  id: string;
  vault_id: string;
  name: string;
  command: string;
  description: string | null;
  run_on_connect: boolean;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface SyncState {
  id: string;
  backend_type: SyncBackendType;
  backend_config: string; // JSON string
  last_sync_at: string | null;
  last_sync_hash: string | null;
  sync_interval: number;
  enabled: boolean;
  created_at: string;
  updated_at: string;
}

/** One push or pull, as the sync history lists it. Never holds a password or key. */
export interface SyncHistoryEvent {
  id: string;
  timestamp: string;
  direction: 'push' | 'pull';
  outcome: 'success' | 'conflict' | 'error';
  details: string;
}

/**
 * What the user chose. `password`: the synced copy's own, when it was changed on another device
 * (#7449). It only counts for this one sync.
 */
export interface SyncAnswer {
  token: string;
  keep: 'local' | 'remote';
  password?: string;
}

/** Asked before a manual sync replaces changes (#7510). */
export interface SyncQuestion {
  /** The button that was used. */
  direction: 'push' | 'pull';
  /** What the synced copy is: unchanged, changed by another device, another vault, or unreadable. */
  remote: 'same' | 'changed' | 'different' | 'unreadable';
  /** This vault has changes that were never synced. */
  localChanged: boolean;
  /** The synced copy can replace this vault (not when it doesn't open, or is another vault). */
  canUseSynced: boolean;
  /** It doesn't open with this vault's password, but it may with the password of another device. */
  canEnterPassword: boolean;
  /** Stands for both sides as they were when this was asked; an answer only counts for these. */
  token: string;
}

export type SyncResult =
  | { outcome: 'pushed' | 'pulled' | 'unchanged' | 'kept' }
  | { outcome: 'question'; question: SyncQuestion };

/** How a master password change ended, once the new password is in use (#7449). */
export interface PasswordChangeResult {
  /** The vault was locked meanwhile, or couldn't be opened again by itself. */
  locked: boolean;
  /** Hardware key unlock: not set up, still on, turned off, or off because it couldn't be stored. */
  hardwareKey: 'none' | 'on' | 'off' | 'failed';
  /** Some old backups are still there; the next unlock tries again. */
  oldBackupsLeft: boolean;
  /** Whether the synced copy has the new password too. `off`: sync isn't set up. */
  sync: 'off' | 'pushed' | 'failed';
  syncError?: string;
}

// --- Sync Backend Types ---

export interface BackendConfig {
  type: SyncBackendType;
  // SFTP / FTP
  host?: string;
  port?: number;
  username?: string;
  password?: string;
  privateKeyId?: string;
  remotePath?: string;
  /**
   * FTP only: explicit FTPS (AUTH TLS, certificate checked). New FTP configs start with it on;
   * false is plain FTP, chosen by the user. Configs saved before #5611 have no value: sync waits
   * until the user picks one (shared/sync-safety.ts, #7492).
   */
  ftpTls?: boolean;
  // S3
  bucket?: string;
  region?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  prefix?: string;
  endpoint?: string;
  /** S3 only: the user chose an http endpoint on another computer (#7492). */
  allowHttp?: boolean;
  // Filesystem
  directoryPath?: string;
}

export interface FileMetadata {
  size: number;
  lastModified: Date;
  etag?: string;
  hash?: string;
}

export interface SyncConnectOptions {
  /** A user is waiting (Test Connection): unknown/changed SSH host keys may be prompted for. */
  interactive?: boolean;
  /**
   * The trusted host keys, read before the vault was locked (#7447). Without it they come from
   * the open vault. Not used with `interactive`.
   */
  knownHosts?: KnownHost[];
}

export interface SyncBackend {
  connect(config: BackendConfig, options?: SyncConnectOptions): Promise<void>;
  disconnect(): Promise<void>;
  testConnection(): Promise<boolean>;
  upload(localPath: string, remotePath: string): Promise<void>;
  download(remotePath: string, localPath: string): Promise<void>;
  getRemoteMetadata(remotePath: string): Promise<FileMetadata | null>;
  readonly type: SyncBackendType;
  readonly displayName: string;
}

// --- SSH / Terminal Types ---

export interface ResolvedCredentials {
  hostname: string;
  port: number;
  username: string;
  password?: string;
  privateKey?: string;
  passphrase?: string;
  allowOldAlgorithms?: boolean;
}

export type SSHSessionStatus = 'connecting' | 'connected' | 'disconnected' | 'error';

export interface SSHSession {
  id: string;
  hostId: string;
  label: string;
  colour: string | null;
  connected: boolean;
  status: SSHSessionStatus;
  /** The address this session connected with. The host may have been edited since (#7496). */
  hostname?: string;
  port?: number;
  username?: string;
  error?: string | null;
  startedAt: string;
}

/** A session that just connected, and the address it went to. */
export type ConnectedSession = Required<Pick<SSHSession, 'id' | 'hostname' | 'port' | 'username'>>;

/**
 * Why a terminal session closed (#4322). `exit`: the remote shell ended (the user typed `exit`, or
 * the shell's command finished), so nothing reconnects. `dropped`: the connection went away
 * without the shell exiting (network loss, server restart, keepalive timeout, SSH error).
 * A session the user closes (tab closed, vault locked or switched) sends no close event.
 */
export type SSHCloseReason = 'exit' | 'dropped';

export interface SSHCloseInfo {
  sessionId: string;
  reason: SSHCloseReason;
  error?: string;
  /** The shell's exit status, when it sent one. */
  exitCode?: number;
}

export type HostKeyVerification = 'accept' | 'reject' | 'always';

export interface HostKeyPrompt {
  /** Identifies the pending prompt when the renderer answers. */
  id: string;
  hostname: string;
  port: number;
  keyType: string;
  fingerprint: string;
  status: 'new' | 'changed';
  /** The keys saved for this server so far, when it now shows another one. */
  saved: SavedHostKey[];
}

export interface SavedHostKey {
  keyType: string;
  fingerprint: string;
}

/** A saved server key as the settings list it. */
export interface KnownHostEntry extends SavedHostKey {
  id: string;
  hostname: string;
  port: number;
  /** When it was first accepted. */
  firstSeen: string;
  trusted: boolean;
}

// --- SFTP Types ---

export interface SFTPEntry {
  filename: string;
  longname: string;
  isDirectory: boolean;
  isSymlink: boolean;
  size: number;
  modifyTime: number;
  accessTime: number;
  permissions: number;
  owner: number;
  group: number;
}

/** What a download does when the local folder already has a file of that name (#5610). */
export type DownloadConflictChoice = 'overwrite' | 'keep-both';

/**
 * `sftp:download` result. Main builds the local file name from the remote path; when that
 * name is taken and no choice was passed, nothing is queued and it answers `exists`. `skipped`: the
 * user said no when main asked about replacing the file (#7465).
 */
export type SFTPDownloadResult =
  | { status: 'queued'; transferId: string; localPath: string }
  | { status: 'exists'; name: string }
  | { status: 'skipped' };

export interface TransferItem {
  id: string;
  localPath: string;
  remotePath: string;
  direction: 'upload' | 'download';
  size: number;
  transferred: number;
  status: 'queued' | 'active' | 'paused' | 'completed' | 'failed';
  error?: string;
}

// --- Keychain Types ---

export interface KeyGenerateOptions {
  keyType: KeyType;
  bits?: number; // RSA: 2048/3072/4096, ECDSA: 256/384/521
  passphrase?: string;
  comment?: string;
  name: string;
}

export type KeyImportSource = 'file' | 'clipboard';

// --- UI / Theme Types ---

export interface TerminalTheme {
  name: string;
  foreground: string;
  background: string;
  cursor: string;
  cursorAccent: string;
  selection: string;
  black: string;
  red: string;
  green: string;
  yellow: string;
  blue: string;
  magenta: string;
  cyan: string;
  white: string;
  brightBlack: string;
  brightRed: string;
  brightGreen: string;
  brightYellow: string;
  brightBlue: string;
  brightMagenta: string;
  brightCyan: string;
  brightWhite: string;
}

export interface UITheme {
  name: string;
  bgPrimary: string;
  bgSecondary: string;
  bgTertiary: string;
  textPrimary: string;
  textSecondary: string;
  textMuted: string;
  accent: string;
  border: string;
  danger: string;
  success: string;
  warning: string;
}

export interface NexusTheme {
  id: string;
  name: string;
  ui: UITheme;
  terminal: TerminalTheme;
  builtIn: boolean;
}

// --- Settings Types ---

export interface NexusSettings {
  autoLockTimeout: number;       // minutes, default 15
  clipboardClearTimeout: number; // seconds, default 30
  theme: string;                 // theme id
  terminalFont: string;          // default 'JetBrains Mono'
  terminalFontSize: number;      // default 14
  scrollbackLines: number;       // default 10000
  cursorStyle: 'block' | 'underline' | 'bar'; // default 'block'
  cursorBlink: boolean;          // default true
  sftpConcurrency: number;       // default 3
  gpuAcceleration: boolean;      // default true
  showHiddenFiles: boolean;      // default false
  defaultVaultPath: string;
}

// --- Vault Tree (UI convenience) ---

export interface VaultTreeNode {
  type: 'vault' | 'group' | 'host';
  id: string;
  label: string;
  icon?: string;
  colour?: string;
  children?: VaultTreeNode[];
  parentId?: string;
  vaultId: string;
}

// ============================================================
// App updates (src/main/updater)
// ============================================================

/**
 * How this build updates itself:
 * - `install`: Windows installer builds download the update in the background (electron-updater)
 *   and ask before restarting into it.
 * - `notify`: macOS (unsigned apps can't self-update) and anything else only say a newer
 *   version exists and link to the downloads page.
 * - `off`: dev / E2E builds, or checks turned off in Settings.
 */
export type UpdateMode = 'install' | 'notify' | 'off';

export type UpdateStatus =
  | { state: 'idle'; mode: UpdateMode }
  | { state: 'checking'; mode: UpdateMode }
  | { state: 'up-to-date'; mode: UpdateMode }
  /** A newer version exists. In `install` mode it is downloading. */
  | { state: 'available'; mode: UpdateMode; version: string }
  /** `install` mode only: downloaded and ready for "Restart to update". */
  | {
      state: 'downloaded';
      mode: UpdateMode;
      version: string;
      /** "Install updates automatically" is on: it installs when Nexus quits. */
      autoInstall?: boolean;
    }
  | { state: 'error'; mode: UpdateMode; message: string };
