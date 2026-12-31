// ============================================================
// Nexus SSH Client — Session Guard (#7432)
// Open SSH and SFTP sessions belong to the vault they were opened from.
// ============================================================
//
// The Lock button keeps the sessions running, but nobody can read, use or list them until the
// same vault is open again. Opening or creating any other vault closes them. The check is here in
// the main process, so it holds whatever the window shows.

import { createHmac, randomBytes } from 'node:crypto';
import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import { vaultEngine } from '../vault';
import { sshManager } from '../ssh';
import { sftpManager } from '../sftp';

export const SESSIONS_LOCKED = 'The vault is locked. Unlock it to use its open sessions.';

class SessionGuard {
  /** False from a lock until a vault is opened. */
  private open = false;
  /** Which vault the running sessions belong to: its file and a digest of its key. */
  private owner: { path: string | null; key: string } | null = null;
  /** Makes the digest useless outside this run of the app. */
  private readonly secret = randomBytes(32);
  /** Goes up each time the sessions are closed, so the window knows its tabs are gone. */
  private epochCount = 0;

  /** Follow the vault. Call once, before any vault can be opened. */
  init(): void {
    vaultEngine.onUnlocked(() => this.vaultOpened());
  }

  /** The Lock button: the sessions keep running, out of reach. */
  hide(): void {
    this.open = false;
    // Output waits in main until a terminal is on screen again and asks for it.
    sshManager.holdOutput();
  }

  /** Close every session (system lock, vault switch, another vault). */
  closeAll(): void {
    this.open = false;
    this.owner = null;
    this.epochCount++;
    try {
      sshManager.destroyAll();
    } catch {
      // Best-effort cleanup
    }
    try {
      sftpManager.destroyAll();
    } catch {
      // Best-effort cleanup
    }
  }

  /** A locked vault was renamed: its sessions stay its own. */
  vaultRenamed(from: string, to: string): void {
    if (this.owner?.path === from) this.owner.path = to;
  }

  /** A locked vault was deleted: nothing can bring its sessions back, so they close. */
  vaultDeleted(path: string): void {
    if (this.owner?.path === path) this.closeAll();
  }

  isOpen(): boolean {
    return this.open;
  }

  epoch(): number {
    return this.epochCount;
  }

  private vaultOpened(): void {
    const path = vaultEngine.getVaultPath();
    const dbKey = vaultEngine.getDbKey();
    const key = dbKey ? createHmac('sha256', this.secret).update(dbKey).digest('hex') : '';
    if (this.owner) {
      // After a lock only the same key proves it is the same vault: a file can be replaced
      // under the same name. While open, the app itself reopens the vault (a sync pull or a
      // password change, which can bring a new key), and then the file is what stays the same.
      const same = this.open ? this.owner.path === path : key !== '' && this.owner.key === key;
      if (!same) this.closeAll();
    }
    this.owner = { path, key };
    this.open = true;
  }
}

export const sessionGuard = new SessionGuard();

/** `ipcMain.handle` for a call that uses a session: refused while the vault is locked. */
export function handleSessionCall<A extends unknown[]>(
  channel: string,
  handler: (event: IpcMainInvokeEvent, ...args: A) => unknown,
): void {
  ipcMain.handle(channel, (event, ...args) =>
    sessionGuard.isOpen()
      ? handler(event, ...(args as A))
      : { success: false as const, error: SESSIONS_LOCKED },
  );
}
