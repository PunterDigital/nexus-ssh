import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type {
  ConnectedSession,
  HostKeyPrompt,
  Host,
  HostInput,
  HostKeyVerification,
  HostLoginDraft,
  Identity,
  IdentityInput,
  PasswordChangeResult,
  PasswordOwner,
  KnownHostEntry,
  SSHCloseInfo,
  SyncAnswer,
  SyncResult,
  UpdateStatus,
} from '../shared/types';
import type { HardwareKeyStatus } from '../shared/hardware-key';
import type { SecurityEvent } from '../shared/security-events';

/**
 * Nexus preload script.
 * Exposes a controlled API surface to the renderer via contextBridge.
 * All methods are thin wrappers around ipcRenderer.invoke.
 *
 * IPC handlers return { success: boolean, data?, error? } envelopes.
 * The `call` helper unwraps them so the renderer gets clean values.
 */

async function call<T = unknown>(channel: string, ...args: unknown[]): Promise<T> {
  const result = await ipcRenderer.invoke(channel, ...args);
  if (result && typeof result === 'object' && 'success' in result) {
    if (!result.success) {
      throw new Error(result.error || 'Unknown error');
    }
    return result.data as T;
  }
  return result as T;
}

const nexusAPI = {
  // ── Vault ──────────────────────────────────────────────────
  vault: {
    create: (password: string, name?: string) =>
      call('vault:create', password, name),
    unlock: (password: string, vaultPath?: string) =>
      call('vault:unlock', password, vaultPath),
    lock: () =>
      call('vault:lock'),
    isUnlocked: () =>
      call<boolean>('vault:isUnlocked'),
    exists: () =>
      call<boolean>('vault:exists'),
    list: () =>
      call<string[]>('vault:list'),
    /** Lock the open vault and close every SSH/SFTP session, ready to open another vault. */
    switch: () =>
      call('vault:switch'),
    /** Path of the unlocked vault, or null when locked. */
    current: () =>
      call<string | null>('vault:current'),
    /** Changes each time main closed the open sessions. */
    sessionEpoch: () =>
      call<number>('vault:session-epoch'),
    /** `prfOutput`: what the hardware key answered, to keep it working with the new password. */
    changePassword: (oldPassword: string, newPassword: string, prfOutput?: string) =>
      call<PasswordChangeResult>('vault:change-password', oldPassword, newPassword, prfOutput),
    /** Rename a locked vault's files (and its unlock data). Resolves to the new path. */
    rename: (vaultPath: string, newName: string) =>
      call<string>('vault:rename', vaultPath, newName),
    /** Move a locked vault's files to the Recycle Bin / Trash. */
    delete: (vaultPath: string) =>
      call('vault:delete', vaultPath),
    showInFolder: (vaultPath: string) =>
      call('vault:show-in-folder', vaultPath),
  },

  // ── Hardware key (FIDO2/WebAuthn PRF) ─────────────────────
  hardwareKey: {
    has: (vaultPath: string) => call<boolean>('hwkey:has', vaultPath),
    status: (vaultPath: string) => call<HardwareKeyStatus>('hwkey:status', vaultPath),
    getInfo: (vaultPath: string) =>
      call<{
        credentialId: string;
        prfSalt: string;
        rpId: string;
        userHandle: string;
        passwordless: boolean;
        userVerification: 'preferred' | 'discouraged';
      }>('hwkey:get-info', vaultPath),
    /** Add a key to the open vault, which has to be the one at `vaultPath` if that is given. */
    setup: (payload: {
      vaultPath?: string;
      credentialId: string;
      prfSalt: string;
      prfOutput: string;
      rpId: string;
      userHandle: string;
      userVerification?: 'preferred' | 'discouraged';
    }) => call('hwkey:setup', payload),
    createPasswordless: (payload: {
      name?: string;
      credentialId: string;
      prfSalt: string;
      prfOutput: string;
      rpId: string;
      userHandle: string;
      userVerification?: 'preferred' | 'discouraged';
    }) => call<string>('hwkey:create-passwordless', payload),
    unlock: (payload: { vaultPath: string; prfOutput: string }) =>
      call<string>('hwkey:unlock', payload),
    /** Remove the key from the open vault. Its master password has to open it from then on. */
    remove: (vaultPath: string, password: string) => call('hwkey:remove', vaultPath, password),
  },

  // ── PIN quick-unlock (#2653) ──────────────────────────────
  pin: {
    /** Whether the vault can be unlocked with a PIN this session, and the wrong tries left. */
    status: (vaultPath: string) =>
      call<{ enabled: boolean; attemptsLeft: number }>('pin:status', vaultPath),
    /** Turn PIN unlock on, or change the PIN, for the open vault. */
    setup: (pin: string) => call<{ enabled: boolean; attemptsLeft: number }>('pin:setup', pin),
    /** Turn PIN unlock off for the open vault. */
    clear: () => call('pin:clear'),
    unlock: (vaultPath: string, pin: string) => call<string>('pin:unlock', vaultPath, pin),
  },

  // ── CRUD ──────────────────────────────────────────────────
  vaults: {
    list: () => call('vaults:list'),
    create: (data: unknown) => call('vaults:create', data),
    update: (id: string, data: unknown) => call('vaults:update', id, data),
    delete: (id: string) => call('vaults:delete', id),
  },
  groups: {
    list: (vaultId: string) => call('groups:list', vaultId),
    create: (data: unknown) => call('groups:create', data),
    update: (id: string, data: unknown) => call('groups:update', id, data),
    delete: (id: string) => call('groups:delete', id),
  },
  hosts: {
    list: (vaultId: string) => call('hosts:list', vaultId),
    get: (id: string) => call('hosts:get', id),
    create: (data: unknown) => call('hosts:create', data),
    update: (id: string, data: Partial<HostInput>) => call<Host>('hosts:update', id, data),
    delete: (id: string) => call('hosts:delete', id),
  },
  identities: {
    list: (vaultId: string) => call('identities:list', vaultId),
    create: (data: unknown) => call('identities:create', data),
    update: (id: string, data: Partial<IdentityInput>) => call<Identity>('identities:update', id, data),
    delete: (id: string) => call('identities:delete', id),
  },
  /** One saved password, when the user selects Show (#7488). */
  savedPassword: (owner: PasswordOwner, id: string) =>
    call<string | null>('saved-password:get', owner, id),
  tags: {
    list: () => call('tags:list'),
    create: (data: unknown) => call('tags:create', data),
    update: (id: string, data: unknown) => call('tags:update', id, data),
    delete: (id: string) => call('tags:delete', id),
    setHostTags: (hostId: string, tagIds: string[]) => call('host-tags:set', hostId, tagIds),
    getHostTags: (hostId: string) => call('host-tags:get', hostId),
  },
  knownHosts: {
    list: () => call<KnownHostEntry[]>('known-hosts:list'),
    delete: (id: string) => call('known-hosts:delete', id),
    trust: (id: string, trusted: boolean) => call('known-hosts:trust', id, trusted),
  },

  // ── SSH ────────────────────────────────────────────────────
  ssh: {
    connect: (hostId: string) => call<ConnectedSession>('ssh:connect', hostId),
    testConnect: (login: HostLoginDraft) => call('ssh:test-connect', login),
    markReady: (sessionId: string) => call<string>('ssh:mark-ready', sessionId),
    disconnect: (sessionId: string) =>
      call('ssh:disconnect', sessionId),
    write: (sessionId: string, data: string) =>
      call('ssh:write', sessionId, data),
    resize: (sessionId: string, cols: number, rows: number) =>
      call('ssh:resize', sessionId, cols, rows),
    listSessions: () =>
      call('ssh:list-sessions'),
    onData: (callback: (sessionId: string, data: string) => void) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        payload: { sessionId: string; data: string },
      ) => callback(payload.sessionId, payload.data);
      ipcRenderer.on('ssh:data', listener);
      return () => {
        ipcRenderer.removeListener('ssh:data', listener);
      };
    },
    /** Connect a dropped terminal session again under the same id (#4322). */
    reconnect: (sessionId: string) => call<ConnectedSession>('ssh:reconnect', sessionId),
    /** A session ended on its own: the shell exited or the connection was lost. */
    onClose: (callback: (info: SSHCloseInfo) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, payload: SSHCloseInfo) => callback(payload);
      ipcRenderer.on('ssh:close', listener);
      return () => {
        ipcRenderer.removeListener('ssh:close', listener);
      };
    },
    // Host-key verification: main asks, the renderer answers with the prompt's id.
    onHostKeyPrompt: (callback: (prompt: HostKeyPrompt) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, prompt: HostKeyPrompt) => callback(prompt);
      ipcRenderer.on('ssh:host-key-prompt', listener);
      return () => {
        ipcRenderer.removeListener('ssh:host-key-prompt', listener);
      };
    },
    onHostKeyDismiss: (callback: (id: string) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, id: string) => callback(id);
      ipcRenderer.on('ssh:host-key-dismiss', listener);
      return () => {
        ipcRenderer.removeListener('ssh:host-key-dismiss', listener);
      };
    },
    respondHostKey: (id: string, answer: HostKeyVerification) =>
      call('ssh:host-key-response', id, answer),
  },

  // ── SFTP ───────────────────────────────────────────────────
  sftp: {
    list: (sessionId: string, remotePath: string) =>
      call('sftp:list', sessionId, remotePath),
    upload: (sessionId: string, localPath: string, remotePath: string) =>
      call('sftp:upload', sessionId, localPath, remotePath),
    /**
     * Download into the folder `localDir`; main picks and checks the file name (#5610).
     * Resolves `{ status: 'exists', name }` when that name is taken and `onExists` is unset.
     */
    download: (
      sessionId: string,
      remotePath: string,
      localDir: string,
      onExists?: 'overwrite' | 'keep-both',
    ) => call('sftp:download', sessionId, remotePath, localDir, onExists),
    mkdir: (sessionId: string, remotePath: string) =>
      call('sftp:mkdir', sessionId, remotePath),
    /** A directory is deleted with everything in it. */
    delete: (sessionId: string, remotePath: string, isDirectory = false) =>
      call('sftp:delete', sessionId, remotePath, isDirectory),
    rename: (sessionId: string, oldPath: string, newPath: string) =>
      call('sftp:rename', sessionId, oldPath, newPath),
    stat: (sessionId: string, remotePath: string) =>
      call('sftp:stat', sessionId, remotePath),
    chmod: (sessionId: string, remotePath: string, mode: string) =>
      call('sftp:chmod', sessionId, remotePath, mode),
    pauseTransfer: (transferId: string) => call('sftp:transfer-pause', transferId),
    resumeTransfer: (transferId: string) => call('sftp:transfer-resume', transferId),
    cancelTransfer: (transferId: string) => call('sftp:transfer-cancel', transferId),
    onTransferProgress: (callback: (progress: unknown) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, progress: unknown) =>
        callback(progress);
      ipcRenderer.on('sftp:transfer-progress', listener);
      return () => {
        ipcRenderer.removeListener('sftp:transfer-progress', listener);
      };
    },
  },

  // ── Keychain ───────────────────────────────────────────────
  keychain: {
    listKeys: (vaultId: string) =>
      call('keychain:list', vaultId),
    generateKey: (options: unknown) =>
      call('keychain:generate', options),
    importKey: (params: unknown) =>
      call('keychain:import', params),
    exportPublicKey: (keyId: string) =>
      call('keychain:export-public', keyId),
    deleteKey: (keyId: string) =>
      call('keychain:delete', keyId),
    getPublicKey: (keyId: string) =>
      call('keychain:get-public', keyId),
    getFullKey: (keyId: string) =>
      call('keychain:get-full', keyId),
  },

  // ── Sync ───────────────────────────────────────────────────
  sync: {
    configure: (config: unknown) =>
      call('sync:configure', config),
    getConfig: () =>
      call('sync:get-config'),
    push: (answer?: SyncAnswer) =>
      call<SyncResult>('sync:push', answer),
    pull: (answer?: SyncAnswer) =>
      call<SyncResult>('sync:pull', answer),
    getStatus: () =>
      call('sync:get-status'),
    setEnabled: (enabled: boolean) =>
      call('sync:set-enabled', enabled),
    testConnection: (config: unknown) =>
      call<boolean>('sync:test-connection', config),
    onSyncStatus: (callback: (status: unknown) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, status: unknown) =>
        callback(status);
      ipcRenderer.on('sync:status-update', listener);
      return () => {
        ipcRenderer.removeListener('sync:status-update', listener);
      };
    },
    /** How the sync before a lock went: an error message, or null when it worked. */
    onLockResult: (callback: (error: string | null) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, error: string | null) =>
        callback(error);
      ipcRenderer.on('sync:lock-result', listener);
      return () => {
        ipcRenderer.removeListener('sync:lock-result', listener);
      };
    },
  },

  // ── Snippets ───────────────────────────────────────────────
  snippets: {
    list: (vaultId: string) =>
      call('snippets:list', vaultId),
    create: (snippet: unknown) =>
      call('snippets:create', snippet),
    update: (id: string, snippet: unknown) =>
      call('snippets:update', id, snippet),
    delete: (id: string) =>
      call('snippets:delete', id),
  },

  // ── Settings ───────────────────────────────────────────────
  settings: {
    get: (key: string) =>
      call('settings:get', key),
    set: (key: string, value: unknown) =>
      call('settings:set', key, value),
    getAll: () =>
      call('settings:get-all'),
    reset: (key: string) =>
      call('settings:reset', key),
    onChanged: (callback: (key: string, value: unknown) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, key: string, value: unknown) =>
        callback(key, value);
      ipcRenderer.on('settings:changed', listener);
      return () => {
        ipcRenderer.removeListener('settings:changed', listener);
      };
    },
  },

  // ── Clipboard ──────────────────────────────────────────────
  clipboard: {
    /** False when clipboard history may keep a copy. */
    copySecure: (text: string) =>
      call<boolean>('clipboard:copy-secure', text),
  },

  // ── Security events (#7484) ────────────────────────────────
  securityEvents: {
    /** Newest first. */
    list: () => call<SecurityEvent[]>('security:events-list'),
    /** Failed unlocks since the last visit; answered once per unlock. */
    failedUnlocks: () => call<number>('security:failed-unlocks'),
  },

  // ── External links ─────────────────────────────────────────
  shell: {
    /** Opens an allow-listed https link (repository, downloads page) in the default browser. */
    openExternal: (url: string) => call('shell:open-external', url),
  },

  // ── App-level settings (stored outside the encrypted vault) ──
  appSettings: {
    get: (key: string) => call('app-settings:get', key),
    set: (key: string, value: unknown) => call('app-settings:set', key, value),
    getAll: () => call<Record<string, unknown>>('app-settings:get-all'),
  },

  // ── App updates ────────────────────────────────────────────
  updater: {
    getStatus: () => call<UpdateStatus>('updater:get-status'),
    check: () => call<UpdateStatus>('updater:check'),
    install: () => call('updater:install'),
    openDownloads: () => call('updater:open-downloads'),
    onStatus: (callback: (status: UpdateStatus) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, status: UpdateStatus) =>
        callback(status);
      ipcRenderer.on('updater:status', listener);
      return () => {
        ipcRenderer.removeListener('updater:status', listener);
      };
    },
  },

  // ── Local filesystem (for SFTP browser's local pane) ──────
  fs: {
    list: (dirPath: string) => call('fs:list', dirPath),
    home: () => call<string>('fs:home'),
    openVaultDir: () => call<string>('fs:open-vault-dir'),
    pickDirectory: () => call<string | null>('fs:pick-directory'),
    pickFile: (options?: {
      title?: string;
      filters?: { name: string; extensions: string[] }[];
    }) =>
      call<{ filePaths: string[]; canceled: boolean }>('fs:pick-file', options),
    /** Absolute path of a File from an OS drag-and-drop (File.path was removed in Electron 32). */
    getPathForFile: (file: File): string => webUtils.getPathForFile(file),
  },

  // ── System events (from main → renderer) ───────────────────
  system: {
    onSuspend: (callback: () => void) => {
      const listener = () => callback();
      ipcRenderer.on('system:suspend', listener);
      return () => {
        ipcRenderer.removeListener('system:suspend', listener);
      };
    },
    onResume: (callback: () => void) => {
      const listener = () => callback();
      ipcRenderer.on('system:resume', listener);
      return () => {
        ipcRenderer.removeListener('system:resume', listener);
      };
    },
    onLock: (callback: () => void) => {
      const listener = () => callback();
      ipcRenderer.on('system:lock', listener);
      return () => {
        ipcRenderer.removeListener('system:lock', listener);
      };
    },
    onUnlock: (callback: () => void) => {
      const listener = () => callback();
      ipcRenderer.on('system:unlock', listener);
      return () => {
        ipcRenderer.removeListener('system:unlock', listener);
      };
    },
    onVaultLocked: (callback: () => void) => {
      const listener = () => callback();
      ipcRenderer.on('security:vault-locked', listener);
      return () => {
        ipcRenderer.removeListener('security:vault-locked', listener);
      };
    },
  },
};

contextBridge.exposeInMainWorld('nexus', nexusAPI);

// Type declaration for renderer access
export type NexusAPI = typeof nexusAPI;

// The header's room for the macOS window buttons is plain CSS on these two classes (globals.css,
// #6149), so it's right from the first paint and doesn't depend on which view is showing.
if (process.platform === 'darwin') {
  window.addEventListener('DOMContentLoaded', () => {
    document.documentElement.classList.add('platform-darwin');
  });
  ipcRenderer.on('window:full-screen', (_event, fullScreen: boolean) => {
    document.documentElement.classList.toggle('window-full-screen', fullScreen);
  });
}
