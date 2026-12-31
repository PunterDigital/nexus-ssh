import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { IpcMain, IpcMainInvokeEvent } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import { guardIpc, isTrustedSender } from '../../src/main/security/ipc-guard';

const ORIGIN = 'http://localhost:51234';
const from = (url: string, parent: unknown = null) =>
  ({ senderFrame: { url, parent } }) as unknown as IpcMainInvokeEvent;

describe('isTrustedSender (#7504)', () => {
  it("accepts the app's own page", () => {
    expect(isTrustedSender(from(`${ORIGIN}/index.html#design-system`), ORIGIN)).toBe(true);
  });

  it('refuses every other sender', () => {
    for (const url of [
      'http://localhost:51235/index.html',
      'http://localhost:5123/index.html',
      'http://127.0.0.1:51234/index.html',
      'https://localhost:51234/index.html',
      'http://localhost:51234@example.com/',
      'about:blank',
      'chrome-error://chromewebdata/',
      '',
    ])
      expect(isTrustedSender(from(url), ORIGIN)).toBe(false);
    expect(isTrustedSender(from(`${ORIGIN}/index.html`, {}), ORIGIN)).toBe(false); // a subframe
    expect(isTrustedSender({ senderFrame: null }, ORIGIN)).toBe(false);
    expect(isTrustedSender(from(`${ORIGIN}/`), null)).toBe(false); // no page of ours yet
  });
});

describe('guardIpc (#7504)', () => {
  it('runs a handler only for a trusted sender', () => {
    const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
    const ipc = {
      handle: (channel: string, fn: never) => void handlers.set(channel, fn),
      handleOnce: (channel: string, fn: never) => void handlers.set(channel, fn),
    } as unknown as Pick<IpcMain, 'handle' | 'handleOnce'>;
    guardIpc(ipc, () => ORIGIN);

    for (const method of ['handle', 'handleOnce'] as const) {
      const listener = vi.fn((_event: unknown, a: unknown, b: unknown) => [a, b]);
      ipc[method](method, listener);
      const call = handlers.get(method)!;
      expect(() => call(from('http://localhost:1/'), 1, 2)).toThrow(/Refused/);
      expect(listener).not.toHaveBeenCalled();
      expect(call(from(`${ORIGIN}/index.html`), 1, 2)).toEqual([1, 2]);
    }
  });

  it('covers all of main: nothing listens with ipcMain.on, which it does not guard', () => {
    const root = path.resolve(__dirname, '../../src/main');
    const users = readdirSync(root, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.ts'))
      .filter((file) =>
        /ipcMain\s*\.\s*(on|once|addListener)\b/.test(readFileSync(path.join(root, file), 'utf8'))
      );
    expect(users).toEqual([]);
  });
});
