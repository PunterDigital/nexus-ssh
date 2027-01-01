/**
 * Keeps a copy of an encryption key that Electron is about to replace (#9142). Windows only.
 *
 * When Windows can't open the key in `Local State`, Electron makes a new one and overwrites the old
 * one about 10 seconds after the start (see os-key.ts). Hardware-key records made with the old key
 * can't be read without it. So when a record can't be read at the start, the saved key is copied to
 * `hwkey-store/old-os-keys.json` first, exactly as Windows protected it: only the same Windows
 * account can open it. The bare key is never known here.
 *
 * Each copy lists the records it is kept for, by the SHA-256 of their contents, so a rename doesn't
 * matter. It is deleted once none of them is left: the vault was deleted, or its key was removed or
 * added again. A record that this PC could never read counts too: that can't be told apart.
 *
 * Nothing reads the keys back yet. Keep them out of logs, error messages and sync.
 */
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { HWKEY_EXTENSION } from './record-names';
import { writeAtomic } from './write-atomic';

export const OLD_OS_KEYS_FILE = 'old-os-keys.json';

interface OldOsKey {
  /** `os_crypt.encrypted_key` as it was in `Local State`. */
  key: string;
  /** SHA-256 of each record it is kept for. */
  records: string[];
}

/** One at a time: each step reads the file and writes it again. */
let queue: Promise<void> = Promise.resolve();
function inTurn(task: () => Promise<void>): Promise<void> {
  queue = queue.then(task).catch(() => {
    /* The records are untouched. The next start tries again. */
  });
  return queue;
}

/** Chromium puts "DPAPI" in front of a key that Windows protected. Nothing else is ever copied. */
const isProtected = (key: string) => Buffer.from(key, 'base64').subarray(0, 5).toString('latin1') === 'DPAPI';

const isMissing = (err: unknown) => (err as NodeJS.ErrnoException).code === 'ENOENT';

/** The records in the store, by the SHA-256 of their contents. */
async function readRecords(storeDir: string): Promise<Map<string, Buffer>> {
  const files = await fs.promises.readdir(storeDir).catch((err: unknown) => {
    if (isMissing(err)) return [];
    throw err;
  });
  const records = new Map<string, Buffer>();
  for (const file of files.filter((f) => f.endsWith(HWKEY_EXTENSION))) {
    const data = await fs.promises.readFile(path.join(storeDir, file));
    records.set(createHash('sha256').update(data).digest('hex'), data);
  }
  return records;
}

async function readCopies(storeDir: string): Promise<OldOsKey[]> {
  let text: string;
  try {
    text = await fs.promises.readFile(path.join(storeDir, OLD_OS_KEYS_FILE), 'utf8');
  } catch (err) {
    if (isMissing(err)) return [];
    throw err;
  }
  try {
    const { keys } = JSON.parse(text) as { keys: OldOsKey[] };
    return keys.filter((k) => typeof k.key === 'string' && Array.isArray(k.records));
  } catch {
    return [];
  }
}

async function writeCopies(storeDir: string, before: OldOsKey[], after: OldOsKey[]): Promise<void> {
  const file = path.join(storeDir, OLD_OS_KEYS_FILE);
  if (after.length === 0) {
    await fs.promises.rm(file, { force: true });
    await fs.promises.rm(`${file}.tmp`, { force: true }); // from a write that was cut off
  } else if (JSON.stringify(after) !== JSON.stringify(before)) {
    await writeAtomic(file, Buffer.from(JSON.stringify({ keys: after })));
  }
}

const stillNeeded = (copies: OldOsKey[], records: Map<string, Buffer>): OldOsKey[] =>
  copies
    .map(({ key, records: kept }) => ({ key, records: kept.filter((hash) => records.has(hash)) }))
    .filter((copy) => copy.records.length > 0);

/**
 * Call once at the start, with the key that was saved then. `canRead` says whether the key that
 * Electron uses now reads a record.
 */
export function keepOldOsKey(
  storeDir: string,
  savedKey: string | null,
  canRead: (record: Buffer) => Promise<boolean>,
): Promise<void> {
  return inTurn(async () => {
    const records = await readRecords(storeDir);
    const before = await readCopies(storeDir);
    // The saved key's own entry is made again below: its records may be readable now.
    const after = stillNeeded(before, records).filter((copy) => copy.key !== savedKey);
    const covered = new Set(after.flatMap((copy) => copy.records));
    if (savedKey && isProtected(savedKey)) {
      const unreadable: string[] = [];
      for (const [hash, data] of records) {
        if (!covered.has(hash) && !(await canRead(data))) unreadable.push(hash);
      }
      if (unreadable.length > 0) after.push({ key: savedKey, records: unreadable });
    }
    await writeCopies(storeDir, before, after);
  });
}

/** Call after a record was deleted or replaced: a copy that no record needs any more is deleted. */
export function dropUnneededOsKeys(storeDir: string): Promise<void> {
  return inTurn(async () => {
    const before = await readCopies(storeDir);
    await writeCopies(storeDir, before, stillNeeded(before, await readRecords(storeDir)));
  });
}
