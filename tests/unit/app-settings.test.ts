import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const fake = vi.hoisted(() => ({
  userData: '',
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => Promise<{ success: boolean; data?: unknown }>>(),
}));
vi.mock('electron', () => ({
  app: { getPath: () => fake.userData },
  ipcMain: { handle: (channel: string, handler: never) => fake.handlers.set(channel, handler) },
}));

import { registerAppSettingsHandlers } from '../../src/main/ipc/app-settings-handlers';
import { IPC } from '../../src/shared/constants';

const file = () => path.join(fake.userData, 'app-settings.json');
const onDisk = () => JSON.parse(readFileSync(file(), 'utf8')) as Record<string, unknown>;
const set = (key: string, value: unknown) => fake.handlers.get(IPC.APP_SETTINGS_SET)!(null, key, value);
const get = async (key: string) => (await fake.handlers.get(IPC.APP_SETTINGS_GET)!(null, key)).data;

beforeEach(() => {
  fake.userData = mkdtempSync(path.join(tmpdir(), 'nexus-appset-'));
  registerAppSettingsHandlers();
});
afterEach(() => rmSync(fake.userData, { recursive: true, force: true }));

describe('app settings', () => {
  it('keeps every value of saves that come right after each other, and the last one of each', async () => {
    for (let round = 0; round < 50; round++) {
      await Promise.all([
        set('sidebarWidth', 260),
        set('sidebarCollapsed', round),
        set('theme', 'nord'),
        set('theme', 'tokyo-night'),
      ]);
      expect(onDisk()).toEqual({ sidebarWidth: 260, sidebarCollapsed: round, theme: 'tokyo-night' });
    }
  });

  it('a read during a save sees whole settings', async () => {
    await set('theme', 'nord');
    for (let round = 0; round < 50; round++) {
      const saving = set('sidebarWidth', round);
      const reads = await Promise.all(Array.from({ length: 5 }, () => get('theme')));
      expect(reads).toEqual(Array(5).fill('nord'));
      await saving;
    }
    expect(readdirSync(fake.userData)).toEqual(['app-settings.json']);
  });

  it('a file that is there but cannot be read is an error, a malformed one starts again', async () => {
    mkdirSync(file());
    expect((await set('theme', 'nord')).success).toBe(false);
    rmdirSync(file());
    writeFileSync(file(), '{"theme":');
    expect((await set('theme', 'nord')).success).toBe(true);
    expect(onDisk()).toEqual({ theme: 'nord' });
  });
});
