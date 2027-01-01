// ============================================================
// Nexus SSH Client — App-level Settings IPC Handlers
// Stores UI-only preferences (theme, font size, etc.) in a
// plain JSON file in userData, outside the encrypted vault.
// These persist across vaults and are available before unlock.
// ============================================================

import { ipcMain, app } from 'electron';
import { promises as fs } from 'fs';
import * as path from 'path';
import { IPC } from '../../shared/constants';

function ok<T>(data: T) {
  return { success: true as const, data };
}

function fail(error: string) {
  return { success: false as const, error };
}

function getAppSettingsPath(): string {
  return path.join(app.getPath('userData'), 'app-settings.json');
}

/** One save at a time: each reads the whole file and writes it back (#9209). */
let saves: Promise<unknown> = Promise.resolve();

/** Empty when the file is missing or malformed. Any other problem is an error, so a save can't wipe the rest. */
async function load(): Promise<Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(getAppSettingsPath(), 'utf-8'));
    if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>;
  } catch (err) {
    if (!(err instanceof SyntaxError) && (err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  return {};
}

/** All app settings, after the saves that were asked for before (empty object if they can't be read). */
export async function readAppSettings(): Promise<Record<string, unknown>> {
  await saves;
  return load().catch(() => ({}));
}

type AppSettingListener = (key: string, value: unknown) => void;
const listeners: AppSettingListener[] = [];

/** Main-process code that must follow a setting as it changes (e.g. the updater, #4681). */
export function onAppSettingChanged(listener: AppSettingListener): void {
  listeners.push(listener);
}

/** Through a temp file, so an app that ends half way leaves the old settings whole. */
function save(key: string, value: unknown): Promise<void> {
  const work = saves.then(async () => {
    const all = await load();
    all[key] = value;
    const file = getAppSettingsPath();
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(`${file}.tmp`, JSON.stringify(all, null, 2), 'utf-8');
    await fs.rename(`${file}.tmp`, file);
  });
  saves = work.catch(() => {});
  return work;
}

export function registerAppSettingsHandlers(): void {
  ipcMain.handle(IPC.APP_SETTINGS_GET, async (_event, key: string) => {
    try {
      const all = await readAppSettings();
      return ok(all[key] ?? null);
    } catch (err: unknown) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  });

  ipcMain.handle(
    IPC.APP_SETTINGS_SET,
    async (_event, key: string, value: unknown) => {
      try {
        await save(key, value);
        for (const listener of listeners) listener(key, value);
        return ok(null);
      } catch (err: unknown) {
        return fail(err instanceof Error ? err.message : String(err));
      }
    },
  );

  ipcMain.handle(IPC.APP_SETTINGS_GET_ALL, async () => {
    try {
      return ok(await readAppSettings());
    } catch (err: unknown) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  });
}
