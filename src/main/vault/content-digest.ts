// ============================================================
// Nexus SSH Client — what a vault holds, as one digest (#7510)
// ============================================================
//
// Sync has to know whether the user changed anything since the last sync. The file itself can't
// tell: connecting to a host, a sync or a saved window size rewrites it too. So this hashes the
// rows people edit, without the columns the app writes by itself.

import { createHash } from 'node:crypto';

type All = (sql: string) => Promise<Array<Record<string, unknown>>>;

/** The tables with the user's own data, in a fixed order. */
const TABLES = [
  'vaults',
  'ssh_keys',
  'identities',
  'groups',
  'hosts',
  'tags',
  'host_tags',
  'known_hosts',
  'snippets',
] as const;

/** Written by the app itself: not a change by the user. */
const IGNORED_COLUMNS = new Set(['updated_at', 'last_connected', 'last_seen']);

/** Tables that are empty in a vault nobody has put anything in yet. */
const USER_TABLES = new Set<string>(['ssh_keys', 'identities', 'groups', 'hosts', 'snippets']);

export interface VaultContent {
  /** SHA-256 over the user's data. */
  digest: string;
  /** Nothing of the user's is in the vault yet. */
  empty: boolean;
}

/** One row as text. Empty columns are left out, so a newly added column changes nothing. */
function rowText(row: Record<string, unknown>): string {
  const keys = Object.keys(row)
    .filter((k) => !IGNORED_COLUMNS.has(k) && row[k] !== null && row[k] !== undefined)
    .sort();
  return JSON.stringify(keys.map((k) => [k, row[k]]));
}

/** `salt` belongs to it: a changed master password must reach the other devices too. */
export async function readContent(all: All, salt: string | null): Promise<VaultContent> {
  const hash = createHash('sha256').update(`${salt?.trim() ?? ''}\n`);
  let empty = true;
  const add = (name: string, rows: Array<Record<string, unknown>>) => {
    hash.update(`${name}\n`);
    for (const text of rows.map(rowText).sort()) hash.update(`${text}\n`);
  };
  for (const table of TABLES) {
    const rows = await all(`SELECT * FROM ${table}`);
    if (rows.length > 0 && USER_TABLES.has(table)) empty = false;
    add(table, rows);
  }
  add('settings', await all(`SELECT key, value FROM app_meta WHERE key LIKE 'setting:%'`));
  return { digest: hash.digest('hex'), empty };
}
