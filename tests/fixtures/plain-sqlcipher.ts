import { createRequire } from 'node:module';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

// A stand-in for SQLCipher with plain SQLite behind the same calls: CI's Linux job can't load the
// native module. Nothing is encrypted, but a file remembers its key and refuses another one.
// Call usePlainSqlcipher() before importing the vault engine.
type Done = (err: Error | null, result?: unknown) => void;
const OPEN_READONLY = 1;
const SKIPPED = /^PRAGMA (cipher_|kdf_)/;

class PlainDatabase {
  private db!: DatabaseSync;
  private key: string | null = null;
  private checked = false;

  constructor(file: string, ...rest: unknown[]) {
    const done = rest.at(-1) as Done;
    queueMicrotask(() =>
      this.answer(done, () => void (this.db = new DatabaseSync(file, { readOnly: rest[0] === OPEN_READONLY }))),
    );
  }
  run = (sql: string, params: SQLInputValue[] | Done, done?: Done) => {
    const [values, answer] = typeof params === 'function' ? [[], params] : [params, done!];
    this.answer(answer, () => {
      const [, pragma, key] = /^PRAGMA (key|rekey) = "x'(\w+)'"/.exec(sql) ?? [];
      if (pragma === 'key') return void (this.key = key);
      if (SKIPPED.test(sql)) return undefined;
      const db = this.opened();
      if (pragma === 'rekey') return db.prepare('UPDATE file_key SET key = ?').run(key);
      return db.prepare(sql).run(...values);
    });
  };
  get = (sql: string, params: SQLInputValue[], done: Done) =>
    this.answer(done, () => this.opened().prepare(sql).get(...params));
  all = (sql: string, params: SQLInputValue[], done: Done) =>
    this.answer(done, () => this.opened().prepare(sql).all(...params));
  exec = (sql: string, done: Done) => this.answer(done, () => this.opened().exec(sql));
  close = (done?: Done) => this.answer(done ?? (() => {}), () => this.db.close());

  private opened(): DatabaseSync {
    if (this.checked) return this.db;
    const tables = this.db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all();
    if (tables.length === 0) {
      this.db.exec('CREATE TABLE file_key (key TEXT)');
      this.db.prepare('INSERT INTO file_key VALUES (?)').run(this.key);
    } else if (this.db.prepare('SELECT key FROM file_key').get()?.key !== this.key) {
      throw new Error('SQLITE_NOTADB: file is not a database');
    }
    this.checked = true;
    return this.db;
  }
  private answer(done: Done, work: () => unknown): void {
    let result: unknown;
    try {
      result = work();
    } catch (err) {
      done(err as Error);
      return;
    }
    done(null, result);
  }
}

/** Put it in require()'s cache: the engine loads SQLCipher that way, which vi.mock doesn't see. */
export function usePlainSqlcipher(): void {
  const load = createRequire(import.meta.url);
  const id = load.resolve('@journeyapps/sqlcipher');
  load.cache[id] = {
    id,
    filename: id,
    loaded: true,
    exports: { Database: PlainDatabase, OPEN_READONLY },
  } as unknown as NodeJS.Module;
}
