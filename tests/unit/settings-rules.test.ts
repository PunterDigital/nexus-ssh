import { describe, expect, it } from 'vitest';
import { settingProblem } from '../../src/main/ipc/settings-rules';

const problem = (key: string, value: unknown) => settingProblem(key, value, async (dir) => dir === '/picked');

describe('settings the window may save (#7465)', () => {
  it('takes the values the settings screen offers', async () => {
    for (const [key, value] of Object.entries({
      autoLockTimeout: 0,
      clipboardClearTimeout: 30,
      theme: 'nord',
      terminalFont: '"Fira Code", monospace',
      terminalFontSize: 8,
      scrollbackLines: 100_000,
      cursorStyle: 'bar',
      cursorBlink: false,
      sftpConcurrency: 10,
      gpuAcceleration: true,
      showHiddenFiles: true,
    })) {
      expect(await problem(key, value), key).toBeNull();
    }
  });

  it('refuses unknown keys, also the names every object has', async () => {
    for (const key of ['nope', '', 'constructor', '__proto__', 'toString']) {
      expect(await problem(key, 'x'), key).toMatch(/Unknown setting/);
    }
  });

  it('refuses values of the wrong type or outside the range', async () => {
    for (const [key, value] of [
      ['terminalFontSize', 7],
      ['terminalFontSize', '14'],
      ['scrollbackLines', 1e9],
      ['sftpConcurrency', 0],
      ['sftpConcurrency', 1.5],
      ['cursorStyle', 'blob'],
      ['cursorBlink', 'yes'],
      ['gpuAcceleration', 1],
      ['theme', ''],
      ['theme', { a: 1 }],
      ['terminalFont', 'x\u001b[2J'],
      ['terminalFont', 'x'.repeat(201)],
      ['autoLockTimeout', -1],
    ] as const) {
      expect(await problem(key, value), `${key}=${String(value)}`).not.toBeNull();
    }
  });

  it('takes a vault folder only from the folder dialog, and empty for the default', async () => {
    expect(await problem('defaultVaultPath', '')).toBeNull();
    expect(await problem('defaultVaultPath', '/picked')).toBeNull();
    expect(await problem('defaultVaultPath', '/Applications/Other.app')).toMatch(/folder dialog/);
    expect(await problem('defaultVaultPath', null)).toMatch(/folder dialog/);
  });
});
