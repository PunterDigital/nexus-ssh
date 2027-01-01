/**
 * Waits until Electron's encryption key is on disk (#8864).
 *
 * On Windows `safeStorage` encrypts with a key that Electron keeps in `Local State` in the profile.
 * On the very first start it makes that key, but saves the file only about 10 seconds later or on a
 * normal quit. When the app ends before that (a crash, a power cut), the next start makes another
 * key, and nothing encrypted with the first one can ever be read again. So nothing is stored with
 * that key until it has been saved. On every later start the key is already there.
 * macOS keeps its key in the keychain, which is saved at once.
 */
import * as fs from 'fs';
import * as path from 'path';

/** Chromium saves 10 s after the change; the rest is for a slow disk. */
const SAVE_TIMEOUT_MS = 30_000;
const POLL_MS = 100;

async function isSaved(userData: string): Promise<boolean> {
  try {
    const state = JSON.parse(await fs.promises.readFile(path.join(userData, 'Local State'), 'utf8')) as {
      os_crypt?: { encrypted_key?: unknown };
    };
    const key = state.os_crypt?.encrypted_key;
    return typeof key === 'string' && key.length > 0;
  } catch {
    return false; // not written yet, or being replaced right now
  }
}

export async function waitForSavedOsKey(
  userData: string,
  platform: NodeJS.Platform = process.platform,
  timeoutMs = SAVE_TIMEOUT_MS,
): Promise<void> {
  if (platform !== 'win32') return;
  const deadline = Date.now() + timeoutMs;
  while (!(await isSaved(userData))) {
    if (Date.now() >= deadline) {
      throw new Error(
        "Windows encryption isn't ready, so the hardware key can't be stored safely. Nothing was changed. Restart Nexus and try again.",
      );
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}
