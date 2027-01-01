import * as fs from 'fs';

/**
 * Write through a temp file and rename, so a crash mid-write can't leave a
 * truncated .hwkey (for a passwordless vault that file is the only way in).
 * `check` gets what is on the disk before it takes the place of the old file.
 */
export async function writeAtomic(
  filePath: string,
  data: Buffer,
  check?: (written: Buffer) => Promise<void>,
): Promise<void> {
  const tmp = `${filePath}.tmp`;
  const handle = await fs.promises.open(tmp, 'w');
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await check?.(await fs.promises.readFile(tmp));
    await fs.promises.rename(tmp, filePath);
  } catch (err) {
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}
