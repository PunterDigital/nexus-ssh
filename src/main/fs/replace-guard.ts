/**
 * Which local files a download may replace, decided in main (#7465). The window asks first too, but
 * main doesn't rely on that: outside a folder the user chose in the system's own dialog, main asks
 * itself, once per folder until the app quits. Hidden files directly in the home folder (.zshrc,
 * .bashrc) are never replaced, because they run at the next login.
 * No Electron imports: unit-tested in tests/unit/replace-guard.test.ts.
 */
import { promises as fs } from 'fs';
import * as path from 'path';

/** Folders from the system's folder dialog, and folders where replacing was confirmed. */
const picked = new Set<string>();
const confirmed = new Set<string>();

const fold = (p: string) => (process.platform === 'linux' ? p : p.toLowerCase());

/** One spelling per folder: links and short Windows names resolved. */
async function real(p: string): Promise<string> {
  return fold(await fs.realpath(p).catch(() => path.resolve(p)));
}

export async function rememberPickedFolder(dir: string): Promise<void> {
  picked.add(await real(dir));
}

export async function isPickedFolder(dir: string): Promise<boolean> {
  return picked.has(await real(dir));
}

export function forgetFolders(): void {
  picked.clear();
  confirmed.clear();
}

/** A hidden file directly in the home folder, also when `file` only links to one. */
async function isHiddenInHome(file: string, home: string): Promise<boolean> {
  const homeDir = await real(home);
  const asNamed = path.join(await real(path.dirname(file)), path.basename(file));
  return [asNamed, await real(file)].some(
    (f) => path.dirname(f) === homeDir && path.basename(f).startsWith('.'),
  );
}

/** Whether a download may replace `file`. Throws for one that is never replaced. */
export async function mayReplace(
  file: string,
  home: string,
  ask: (file: string) => Promise<boolean>,
): Promise<boolean> {
  if (await isHiddenInHome(file, home)) {
    throw new Error('hidden files in your home folder are never replaced. Download it to another folder');
  }
  const folder = await real(path.dirname(file));
  if (picked.has(folder) || confirmed.has(folder)) return true;
  if (!(await ask(file))) return false;
  confirmed.add(folder);
  return true;
}
