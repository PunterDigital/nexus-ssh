import type { Database } from '@journeyapps/sqlcipher';
import { SECURITY_EVENTS_TABLE } from './security-events';

/**
 * Columns added to the hosts table since the first release. Each must allow NULL and mean "as
 * before" then: a synced vault can be opened by older versions, and an empty column doesn't count
 * as a change to the vault (content-digest.ts).
 */
const HOST_COLUMNS = {
  key_id: 'TEXT REFERENCES ssh_keys(id)',
  /** How the host logs in (#7505). */
  auth_method: 'TEXT',
  /** 1: SHA-1 methods may be used (#7500). */
  allow_old_algorithms: 'INTEGER',
} as const;

const call = <T>(run: (done: (err: Error | null, rows?: unknown) => void) => void) =>
  new Promise<T>((resolve, reject) => {
    run((err, rows) => (err ? reject(err) : resolve(rows as T)));
  });

/** Adds the columns and the table a vault from an older version doesn't have yet. Safe to run every time. */
export async function runMigrations(db: Pick<Database, 'all' | 'run'>): Promise<void> {
  const columns = await call<Array<{ name: string }>>((done) => db.all('PRAGMA table_info(hosts)', [], done));
  const existing = new Set(columns.map((c) => c.name));
  for (const [name, type] of Object.entries(HOST_COLUMNS)) {
    if (!existing.has(name)) {
      await call((done) => db.run(`ALTER TABLE hosts ADD COLUMN ${name} ${type}`, [], done));
    }
  }
  await call((done) => db.run(SECURITY_EVENTS_TABLE, [], done));
}
