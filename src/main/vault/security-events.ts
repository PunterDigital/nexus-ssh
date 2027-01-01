/**
 * The vault's list of security events (#7484): the time and the kind, never a name, password, PIN or
 * key. It belongs to this device: a sync pull keeps it (DeviceSyncState) and it isn't a change that
 * sync acts on (content-digest.ts leaves the table out).
 * Unit-tested in tests/unit/security-events.test.ts.
 */
import { MAX_SECURITY_EVENTS, SECURITY_EVENTS, type SecurityEvent } from '../../shared/security-events';

/** Part of the schema, and added to vaults of older versions (migrations.ts). Those ignore it. */
export const SECURITY_EVENTS_TABLE = `CREATE TABLE IF NOT EXISTS security_events (
  id   INTEGER PRIMARY KEY AUTOINCREMENT,
  at   TEXT NOT NULL,
  kind TEXT NOT NULL
)`;

type Run = (sql: string, params?: unknown[]) => Promise<void>;
type All = (sql: string) => Promise<Array<Record<string, unknown>>>;

/** Rows per statement: older SQLite takes at most 999 values. */
const CHUNK = 200;

/** Add events, oldest first, and drop all but the last MAX_SECURITY_EVENTS. */
export async function addEvents(run: Run, events: readonly SecurityEvent[]): Promise<void> {
  for (let i = 0; i < events.length; i += CHUNK) {
    const part = events.slice(i, i + CHUNK);
    await run(
      `INSERT INTO security_events (at, kind) VALUES ${part.map(() => '(?, ?)').join(', ')}`,
      part.flatMap((e) => [e.at, e.kind]),
    );
  }
  await run(
    `DELETE FROM security_events WHERE id NOT IN
       (SELECT id FROM security_events ORDER BY id DESC LIMIT ${MAX_SECURITY_EVENTS})`,
  );
}

/** The events, oldest first. A kind from a newer version is left out. */
export async function readEvents(all: All): Promise<SecurityEvent[]> {
  const rows = await all(`SELECT at, kind FROM security_events ORDER BY id`);
  return (rows as unknown as SecurityEvent[]).filter((e) => Object.hasOwn(SECURITY_EVENTS, e.kind));
}
