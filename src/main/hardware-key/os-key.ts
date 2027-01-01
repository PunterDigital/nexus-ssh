/**
 * Waits until Electron's encryption key is on disk (#8864, #9028).
 *
 * On Windows `safeStorage` encrypts with a key that Electron keeps in `Local State` in the profile,
 * protected by Windows for the signed-in account. Electron makes a new key while it starts when there
 * is none yet, and also when Windows can't open the saved one any more. It saves the new one only
 * about 10 seconds later or on a normal quit. Until then `Local State` has no key, or still the old
 * one. When the app ends before that (a crash, a power cut), nothing encrypted with the new key can
 * ever be read again. So nothing is stored with a key until it is known to be the saved one:
 * - the saved key changed since the start: Electron has just saved the one it uses;
 * - or it is still the same after the time Electron needs to save a new one: it was never replaced.
 * macOS keeps its key in the keychain, which is saved at once.
 */
import * as fs from 'fs';
import * as path from 'path';

/** Chromium saves 10 s after the change; the rest is for a slow disk. */
const SETTLE_MS = 15_000;
const SAVE_TIMEOUT_MS = 30_000;
const POLL_MS = 100;

/** '' when there is no key, null when that can't be told (the file is being replaced right now). */
type SavedKey = string | null;

const readSavedKey = (userData: string): SavedKey => {
  try {
    const state = JSON.parse(fs.readFileSync(path.join(userData, 'Local State'), 'utf8')) as {
      os_crypt?: { encrypted_key?: unknown };
    };
    const key = state.os_crypt?.encrypted_key;
    return typeof key === 'string' ? key : '';
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? '' : null;
  }
};

let atStart: { key: SavedKey; at: number } | null = null;

/** Call once, when the app is ready: a key that Electron replaces is replaced before that. */
export function noteOsKeyAtStart(userData: string, now = performance.now()): void {
  atStart = { key: readSavedKey(userData), at: now };
}

/** The key that was in the profile when the app started. */
export const osKeyAtStart = (): SavedKey => atStart?.key ?? null;

function isSaved(userData: string): boolean {
  if (!atStart) noteOsKeyAtStart(userData);
  const start = atStart!;
  const key = readSavedKey(userData);
  if (!key) return false;
  const changed = start.key !== null && key !== start.key;
  return changed || performance.now() - start.at >= SETTLE_MS;
}

export async function waitForSavedOsKey(
  userData: string,
  platform: NodeJS.Platform = process.platform,
  timeoutMs = SAVE_TIMEOUT_MS,
): Promise<void> {
  if (platform !== 'win32') return;
  const deadline = performance.now() + timeoutMs;
  while (!isSaved(userData)) {
    if (performance.now() >= deadline) {
      throw new Error(
        "Windows encryption isn't ready, so the hardware key can't be stored safely. Nothing was changed. Restart Nexus and try again.",
      );
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}
