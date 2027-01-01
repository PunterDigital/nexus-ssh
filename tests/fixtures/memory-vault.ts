import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { VAULT_SCHEMA } from '../../src/main/vault/schema';

/**
 * The vault's real tables in a plain in-memory SQLite, behind the callback calls of the SQLCipher
 * binding: crud.ts runs its own SQL without the native module or a key.
 */
export function memoryVault(schema = VAULT_SCHEMA) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(schema);
  type Done = (err: Error | null, result?: unknown) => void;
  const run = (kind: 'run' | 'get' | 'all') => (sql: string, params: unknown, done?: Done) => {
    const callback = (typeof params === 'function' ? params : done) as Done | undefined;
    const values = (Array.isArray(params) ? params : []) as SQLInputValue[];
    let result: unknown;
    try {
      result = db.prepare(sql)[kind](...values);
    } catch (err) {
      callback?.(err as Error);
      return;
    }
    callback?.(null, result);
  };
  return { raw: db, run: run('run'), get: run('get'), all: run('all') };
}
