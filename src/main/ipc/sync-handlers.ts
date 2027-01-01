// ============================================================
// Nexus SSH Client — Sync IPC Handlers
// ============================================================

import { ipcMain } from 'electron';
import { IPC } from '../../shared/constants';
import { syncEngine } from '../sync/engine';
import { parseSyncConfig, type SyncConfig } from '../sync/config';
import { refreshSyncSchedule } from '../sync/schedule';
import { vaultEngine } from '../vault/index';
import * as crud from '../vault/crud';
import type { BackendConfig, SyncAnswer, SyncBackendType, SyncResult } from '../../shared/types';

/** Wrap a handler result in a standardised envelope. */
function ok<T>(data: T) {
  return { success: true as const, data };
}

function fail(error: string) {
  return { success: false as const, error };
}

/** A push or pull asked for by the user, with the settings stored in the vault. */
async function syncNow(direction: 'push' | 'pull', answer: unknown): Promise<SyncResult> {
  const vaultPath = vaultEngine.getVaultPath();
  if (!vaultPath) throw new Error('Vault is not unlocked');
  const config = parseSyncConfig(await crud.getSyncState());
  if (!config) throw new Error('No sync backend configured. Open Settings → Vault Sync.');
  const a = answer as SyncAnswer | undefined;
  const valid = typeof a?.token === 'string' && (a.keep === 'local' || a.keep === 'remote');
  const password = typeof a?.password === 'string' && a.password ? a.password : undefined;
  return syncEngine[direction](vaultPath, {
    config: config.backendConfig,
    policy: config.conflictResolution,
    answer: valid ? { token: a.token, keep: a.keep, password } : undefined,
  });
}

export function registerSyncHandlers(): void {
  // ── SYNC_CONFIGURE ──────────────────────────────────────────
  ipcMain.handle(
    IPC.SYNC_CONFIGURE,
    async (
      _event,
      payload: {
        backendType: string;
        backendConfig: BackendConfig;
        syncInterval?: number;
        syncOnLock?: boolean;
        syncOnLaunch?: boolean;
        conflictResolution?: string;
      },
    ) => {
      try {
        // Saving never connects (#7499): push and pull connect with the saved settings
        // themselves, and Test Connection is the user's own choice.
        // Persist the full rich configuration as JSON in backend_config so
        // nothing is lost between sessions.
        const fullConfigJson = JSON.stringify({
          backendConfig: payload.backendConfig ?? { type: payload.backendType },
          syncOnLock: payload.syncOnLock ?? true,
          syncOnLaunch: payload.syncOnLaunch ?? true,
          conflictResolution: payload.conflictResolution ?? 'ask',
        });

        await crud.upsertSyncState({
          backend_type: payload.backendType as SyncBackendType,
          backend_config: fullConfigJson,
          sync_interval: payload.syncInterval ?? 300,
        });
        await refreshSyncSchedule();

        return ok(null);
      } catch (err: unknown) {
        return fail(err instanceof Error ? err.message : String(err));
      }
    },
  );

  // ── SYNC_TEST_CONNECTION ────────────────────────────────────
  // Tests the config from the settings form without replacing the active backend.
  ipcMain.handle(IPC.SYNC_TEST_CONNECTION, async (_event, config: BackendConfig) => {
    if (!config || !config.type) {
      return fail('Choose a sync backend first.');
    }
    const backend = syncEngine.createBackend(config.type);
    try {
      // Interactive: an unknown/changed SSH host key is shown to the user, and trusting it
      // pins it for the background syncs, which never prompt.
      await backend.connect(config, { interactive: true });
      return ok(await backend.testConnection());
    } catch (err: unknown) {
      return fail(err instanceof Error ? err.message : String(err));
    } finally {
      await backend.disconnect().catch(() => {});
    }
  });

  // ── SYNC_GET_CONFIG ─────────────────────────────────────────
  ipcMain.handle(IPC.SYNC_GET_CONFIG, async () => {
    try {
      const state = await crud.getSyncState();
      if (!state) return ok(null);

      // Settings that can't be read show as the defaults
      let config: SyncConfig | null = null;
      try {
        config = parseSyncConfig(state);
      } catch {
        // Saving writes new ones
      }

      return ok({
        backendType: state.backend_type,
        backendConfig: config?.backendConfig ?? { type: state.backend_type },
        syncInterval: state.sync_interval,
        syncOnLock: config?.syncOnLock ?? true,
        syncOnLaunch: config?.syncOnLaunch ?? true,
        conflictResolution: config?.conflictResolution ?? 'ask',
        enabled: state.enabled,
        history: await vaultEngine.readSyncHistory(),
      });
    } catch (err: unknown) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  });

  // ── SYNC_PUSH / SYNC_PULL ───────────────────────────────────
  // Both can come back with a question; the call is then repeated with the answer (#7510).
  for (const [channel, direction] of [
    [IPC.SYNC_PUSH, 'push'],
    [IPC.SYNC_PULL, 'pull'],
  ] as const) {
    ipcMain.handle(channel, async (_event, answer?: unknown) => {
      try {
        return ok(await syncNow(direction, answer));
      } catch (err: unknown) {
        return fail(err instanceof Error ? err.message : String(err));
      }
    });
  }

  // ── SYNC_GET_STATUS ─────────────────────────────────────────
  ipcMain.handle(IPC.SYNC_GET_STATUS, async () => {
    try {
      return ok(syncEngine.getStatus());
    } catch (err: unknown) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  });

  // ── SYNC_SET_ENABLED ────────────────────────────────────────
  ipcMain.handle(IPC.SYNC_SET_ENABLED, async (_event, enabled: boolean) => {
    try {
      // Persist the enabled state
      const existing = await crud.getSyncState();
      if (existing) {
        await crud.upsertSyncState({
          backend_type: existing.backend_type,
          backend_config: existing.backend_config,
          enabled,
        });
      }
      await refreshSyncSchedule();

      return ok(null);
    } catch (err: unknown) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  });
}
