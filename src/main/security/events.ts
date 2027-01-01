/**
 * Recording security events (#7484). Nothing here may stop what the user is doing: an event that
 * can't be written is dropped. Callers wait for it, so no event is being written while the vault file
 * is copied for a sync right after.
 */
import { app, ipcMain } from 'electron';
import * as path from 'path';
import { IPC } from '../../shared/constants';
import type { SecurityEventKind } from '../../shared/security-events';
import { vaultEngine } from '../vault/index';
import { FailedUnlockFile } from './failed-unlocks';

export const failedUnlocks = new FailedUnlockFile(() =>
  path.join(app.getPath('userData'), 'failed-unlocks.json'),
);

/** Failed unlocks the window hasn't been told about yet. */
let untold = 0;
let queue: Promise<void> = Promise.resolve();

function enqueue(work: () => Promise<void>): Promise<void> {
  queue = queue.then(work).catch(() => {});
  return queue;
}

export function recordSecurityEvent(kind: SecurityEventKind): Promise<void> {
  const at = new Date().toISOString();
  return enqueue(() => vaultEngine.addSecurityEvents([{ at, kind }]));
}

export async function recordFailedUnlock(vaultPath: string): Promise<void> {
  await failedUnlocks.add(vaultPath, new Date().toISOString()).catch(() => {});
}

/** Move what was counted while the vault was closed into it. */
async function settle(): Promise<void> {
  const vaultPath = vaultEngine.getVaultPath();
  const failed = vaultPath ? await failedUnlocks.read(vaultPath) : null;
  if (!vaultPath || !failed || vaultEngine.getVaultPath() !== vaultPath) return;
  await vaultEngine.addSecurityEvents(failed.times.map((at) => ({ at, kind: 'unlock_failed' as const })));
  untold = failed.count;
  await failedUnlocks.remove(vaultPath);
}

export function registerSecurityEventHandlers(): void {
  vaultEngine.onUnlocked(() => {
    untold = 0;
    void enqueue(settle);
  });

  ipcMain.handle(IPC.SECURITY_EVENTS_LIST, async () => {
    try {
      return { success: true as const, data: (await vaultEngine.listSecurityEvents()).reverse() };
    } catch (err: unknown) {
      return { success: false as const, error: err instanceof Error ? err.message : String(err) };
    }
  });

  /** How many unlocks failed since the last visit. Answered once per unlock. */
  ipcMain.handle(IPC.SECURITY_FAILED_UNLOCKS, async () => {
    await queue;
    const count = vaultEngine.isUnlocked() ? untold : 0;
    untold = 0;
    return { success: true as const, data: count };
  });
}
