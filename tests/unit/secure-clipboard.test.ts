import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Electron 44's main-process clipboard is async; model it that way.
let clipboardText = '';
let items: Record<string, unknown> = {};
let refuseMarks = false;
vi.mock('electron', () => ({
  clipboard: {
    readText: vi.fn(async () => clipboardText),
    writeText: vi.fn(async (t: string) => {
      clipboardText = t;
    }),
    write: vi.fn(async ([item]: Array<{ data: Record<string, unknown> }>) => {
      if (refuseMarks) throw new Error('format refused');
      items = item.data;
      clipboardText = item.data['text/plain'] as string;
    }),
  },
  ClipboardItem: class {
    constructor(readonly data: Record<string, unknown>) {}
  },
  powerMonitor: { on: vi.fn(), getSystemIdleTime: vi.fn(() => 0) },
  ipcMain: { handle: vi.fn(), on: vi.fn(), once: vi.fn() },
}));
// Keep the native SQLCipher module out of this test.
vi.mock('../../src/main/vault', () => ({ vaultEngine: { isUnlocked: () => false, lock: vi.fn() } }));

const { securityManager } = await import('../../src/main/security');
const { privateMarks } = await import('../../src/main/security/secret-clipboard');
const realPlatform = process.platform;
const onPlatform = (value: string) => Object.defineProperty(process, 'platform', { value });

describe('secure clipboard auto-clear', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    clipboardText = '';
    securityManager.setClipboardClearTimeout(30);
  });
  afterEach(() => {
    onPlatform(realPlatform);
    refuseMarks = false;
    securityManager.clearClipboardTimer();
    vi.useRealTimers();
  });

  it('clears a copied secret after the timeout', async () => {
    await securityManager.copyToClipboardSecure('s3cret');
    expect(clipboardText).toBe('s3cret');

    await vi.advanceTimersByTimeAsync(29_000);
    expect(clipboardText).toBe('s3cret');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(clipboardText).toBe('');
  });

  it('writes the secret together with the marks that keep it out of clipboard history (#7453)', async () => {
    for (const platform of ['win32', 'darwin'] as const) {
      onPlatform(platform);
      expect(await securityManager.copyToClipboardSecure('s3cret')).toBe(true);
      expect(Object.keys(items)).toEqual(['text/plain', ...Object.keys(privateMarks(platform))]);
      await securityManager.clearCopiedSecretNow();
      expect(clipboardText).toBe('');
    }
  });

  it('says so when the marks could not be written, and still clears the secret', async () => {
    onPlatform('win32');
    refuseMarks = true;
    expect(await securityManager.copyToClipboardSecure('s3cret')).toBe(false);
    expect(clipboardText).toBe('s3cret');
    await securityManager.clearCopiedSecretNow();
    expect(clipboardText).toBe('');
    onPlatform('linux');
    expect(await securityManager.copyToClipboardSecure('s3cret')).toBe(false);
  });

  it('the Windows marks say no in the form Windows reads: four zero bytes', async () => {
    const marks = Object.entries(privateMarks('win32'));
    expect(marks.map(([format]) => format.match(/format="(.+)"/)?.[1])).toEqual([
      'ExcludeClipboardContentFromMonitorProcessing',
      'CanIncludeInClipboardHistory',
      'CanUploadToCloudClipboard',
    ]);
    for (const [, blob] of marks) expect([...new Uint8Array(await blob.arrayBuffer())]).toEqual([0, 0, 0, 0]);
  });

  it('leaves the clipboard alone if the user copied something else', async () => {
    await securityManager.copyToClipboardSecure('s3cret');
    clipboardText = 'something the user copied';
    await vi.advanceTimersByTimeAsync(30_000);
    expect(clipboardText).toBe('something the user copied');
  });

  it('still counts as a copied secret while the clear is running, so a quit waits for it (#7438)', async () => {
    await securityManager.copyToClipboardSecure('s3cret');
    void securityManager.clearCopiedSecretNow();
    expect(securityManager.hasCopiedSecret()).toBe(true);
    await securityManager.clearCopiedSecretNow();
    expect(clipboardText).toBe('');
    expect(securityManager.hasCopiedSecret()).toBe(false);
  });

  it('never clears when the timeout is 0 (disabled)', async () => {
    securityManager.setClipboardClearTimeout(0);
    await securityManager.copyToClipboardSecure('s3cret');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(clipboardText).toBe('s3cret');
  });

  it('clears a copied secret at once on lock and before quit (#5612)', async () => {
    await securityManager.copyToClipboardSecure('s3cret');
    expect(securityManager.hasCopiedSecret()).toBe(true);
    await securityManager.clearCopiedSecretNow();
    expect(clipboardText).toBe('');
    expect(securityManager.hasCopiedSecret()).toBe(false);
    // The timer is gone too: nothing runs later.
    clipboardText = 'user text';
    await vi.advanceTimersByTimeAsync(60_000);
    expect(clipboardText).toBe('user text');
  });

  it('the immediate clear also leaves something the user copied since', async () => {
    await securityManager.copyToClipboardSecure('s3cret');
    clipboardText = 'user text';
    await securityManager.clearCopiedSecretNow();
    expect(clipboardText).toBe('user text');
  });
});
