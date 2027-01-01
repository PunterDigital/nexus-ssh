import { rmSync } from 'node:fs';

/**
 * Deletes the temporary folders of a test. Windows can hold on to a file for a moment after the app
 * has closed (a virus scan, a process that is just ending): EPERM or EBUSY. So it tries for a few
 * seconds, and fails only when a folder really can't be deleted (#8865).
 */
export function removeDirs(...dirs: string[]): void {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
