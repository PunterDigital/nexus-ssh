import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { forgetFolders, isPickedFolder, mayReplace, rememberPickedFolder } from '../../src/main/fs/replace-guard';

let root: string;
let home: string;
let work: string;
const file = (dir: string, name: string) => {
  const p = path.join(dir, name);
  writeFileSync(p, 'mine');
  return p;
};

beforeEach(() => {
  forgetFolders();
  root = mkdtempSync(path.join(tmpdir(), 'nexus-replace-'));
  home = path.join(root, 'home');
  work = path.join(root, 'work');
  mkdirSync(home);
  mkdirSync(work);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('which files a download may replace (#7465)', () => {
  it('asks outside a picked folder, and a no is asked again next time', async () => {
    const ask = vi.fn(async () => false);
    expect(await mayReplace(file(work, 'a.txt'), home, ask)).toBe(false);
    expect(await mayReplace(file(work, 'a.txt'), home, ask)).toBe(false);
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it('asks once per folder after a yes, not for its subfolders', async () => {
    const ask = vi.fn(async () => true);
    const sub = path.join(work, 'sub');
    mkdirSync(sub);
    expect(await mayReplace(file(work, 'a.txt'), home, ask)).toBe(true);
    expect(await mayReplace(file(work, 'b.txt'), home, ask)).toBe(true);
    expect(ask).toHaveBeenCalledTimes(1);
    await mayReplace(file(sub, 'c.txt'), home, ask);
    expect(ask).toHaveBeenCalledTimes(2);
    // A confirmed folder isn't one the user picked in the dialog.
    expect(await isPickedFolder(work)).toBe(false);
  });

  it('does not ask in a folder picked in the dialog', async () => {
    const ask = vi.fn(async () => false);
    await rememberPickedFolder(work);
    expect(await isPickedFolder(work)).toBe(true);
    expect(await isPickedFolder(home)).toBe(false);
    expect(await mayReplace(file(work, 'a.txt'), home, ask)).toBe(true);
    expect(ask).not.toHaveBeenCalled();
  });

  it('never replaces a hidden file directly in the home folder, picked or not', async () => {
    const ask = vi.fn(async () => true);
    await rememberPickedFolder(home);
    const rc = file(home, '.zshrc');
    await expect(mayReplace(rc, home, ask)).rejects.toThrow(/hidden files in your home folder/);
    await expect(mayReplace(path.join(work, '..', 'home', '.zshrc'), home, ask)).rejects.toThrow(/hidden files/);
    expect(ask).not.toHaveBeenCalled();
    expect(await mayReplace(file(home, 'notes.txt'), home, ask)).toBe(true);
    // Hidden files elsewhere follow the normal rule.
    expect(await mayReplace(file(work, '.env'), home, ask)).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('sees through a link to such a file or to the home folder', async () => {
    const ask = vi.fn(async () => true);
    const rc = file(home, '.bashrc');
    symlinkSync(rc, path.join(work, 'plain.txt'));
    symlinkSync(home, path.join(work, 'link'));
    await expect(mayReplace(path.join(work, 'plain.txt'), home, ask)).rejects.toThrow(/hidden files/);
    await expect(mayReplace(path.join(work, 'link', '.bashrc'), home, ask)).rejects.toThrow(/hidden files/);
  });
});
