/**
 * Failed unlocks while a vault is closed (#7484): counted in `failed-unlocks.json` next to the
 * settings, because the vault can't be written then. It holds times only, under a hash of the vault's
 * path. No Electron imports: unit-tested in tests/unit/security-events.test.ts.
 */
import { createHash } from 'crypto';
import { promises as fs } from 'fs';
import * as path from 'path';

/** Times kept per vault; `count` goes on. So guessing for hours can't push out the vault's list. */
const MAX_TIMES = 100;

export interface FailedUnlocks {
  count: number;
  /** ISO times of the latest ones, oldest first. */
  times: string[];
}
type Saved = Record<string, FailedUnlocks>;

function idOf(vaultPath: string): string {
  const resolved = path.resolve(vaultPath);
  return createHash('sha256')
    .update(process.platform === 'win32' ? resolved.toLowerCase() : resolved)
    .digest('hex')
    .slice(0, 16);
}

export class FailedUnlockFile {
  /** One change at a time. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly file: () => string) {}

  add(vaultPath: string, at: string): Promise<void> {
    return this.change((saved) => {
      const id = idOf(vaultPath);
      const { count, times } = saved[id] ?? { count: 0, times: [] };
      saved[id] = { count: count + 1, times: [...times, at].slice(-MAX_TIMES) };
    });
  }

  async read(vaultPath: string): Promise<FailedUnlocks | null> {
    await this.queue;
    return (await this.load())[idOf(vaultPath)] ?? null;
  }

  remove(vaultPath: string): Promise<void> {
    return this.change((saved) => void delete saved[idOf(vaultPath)]);
  }

  rename(from: string, to: string): Promise<void> {
    return this.change((saved) => {
      const entry = saved[idOf(from)];
      delete saved[idOf(from)];
      if (entry) saved[idOf(to)] = entry;
    });
  }

  private change(edit: (saved: Saved) => void): Promise<void> {
    const work = this.queue.then(async () => {
      const saved = await this.load();
      const before = JSON.stringify(saved);
      edit(saved);
      const text = JSON.stringify(saved);
      if (text === before) return;
      const tmp = `${this.file()}.tmp`;
      await fs.writeFile(tmp, text, { encoding: 'utf-8', mode: 0o600 });
      await fs.rename(tmp, this.file());
    });
    this.queue = work.catch(() => {});
    return work;
  }

  /** Someone can edit the file, so anything that isn't a count with times is ignored. */
  private async load(): Promise<Saved> {
    const saved: Saved = {};
    try {
      const raw: unknown = JSON.parse(await fs.readFile(this.file(), 'utf-8'));
      for (const [id, entry] of Object.entries(raw ?? {}) as Array<[string, Partial<FailedUnlocks> | null]>) {
        if (!Number.isInteger(entry?.count) || !Array.isArray(entry?.times)) continue;
        const times = entry.times.filter((t) => typeof t === 'string' && !Number.isNaN(Date.parse(t)));
        saved[id] = { count: entry.count!, times: times.slice(-MAX_TIMES) };
      }
    } catch {
      // Not there yet, or damaged: start again
    }
    return saved;
  }
}
