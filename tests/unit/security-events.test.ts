import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FailedUnlockFile } from '../../src/main/security/failed-unlocks';
import { addEvents, readEvents } from '../../src/main/vault/security-events';
import { runMigrations } from '../../src/main/vault/migrations';
import { MAX_SECURITY_EVENTS, failedUnlocksText, type SecurityEvent } from '../../src/shared/security-events';
import { memoryVault } from '../fixtures/memory-vault';

function store(vault = memoryVault()) {
  const call = (kind: 'run' | 'all') => (sql: string, params: unknown[] = []) =>
    new Promise<never>((resolve, reject) =>
      vault[kind](sql, params, (err, result) => (err ? reject(err) : resolve(result as never))),
    );
  return {
    vault,
    add: (events: SecurityEvent[]) => addEvents(call('run'), events),
    read: () => readEvents(call('all')),
  };
}
const event = (i: number, kind: SecurityEvent['kind'] = 'unlocked_password'): SecurityEvent => ({
  at: new Date(1_800_000_000_000 + i * 1000).toISOString(),
  kind,
});

describe('the list of security events in the vault (#7484)', () => {
  it('keeps the last 500, oldest first', async () => {
    const { add, read } = store();
    await add(Array.from({ length: MAX_SECURITY_EVENTS + 20 }, (_, i) => event(i)));
    await add([event(9999, 'password_changed')]);
    const events = await read();
    expect(events).toHaveLength(MAX_SECURITY_EVENTS);
    expect(events[0]).toEqual(event(21));
    expect(events.at(-1)).toEqual(event(9999, 'password_changed'));
  });

  it('adds nothing for an empty list, and leaves out a kind it does not know', async () => {
    const { add, read, vault } = store();
    await add([]);
    vault.raw.exec(`INSERT INTO security_events (at, kind) VALUES ('2027-01-01', 'from_a_newer_version')`);
    await add([event(1)]);
    expect(await read()).toEqual([event(1)]);
  });

  it('holds nothing but the time and the kind', () => {
    const columns = memoryVault().raw.prepare('PRAGMA table_info(security_events)').all();
    expect(columns.map((c) => c.name)).toEqual(['id', 'at', 'kind']);
  });

  it('is added to a vault of an older version', async () => {
    const { vault, add, read } = store();
    vault.raw.exec('DROP TABLE security_events');
    await runMigrations(vault as unknown as Parameters<typeof runMigrations>[0]);
    await add([event(1)]);
    expect(await read()).toEqual([event(1)]);
  });
});

describe('failed unlocks while the vault is closed (#7484)', () => {
  let dir: string;
  let file: string;
  let failed: FailedUnlockFile;
  const A = path.resolve('vaults', 'Home servers.db');
  const B = path.resolve('vaults', 'B.db');
  const at = event(1).at;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'nexus-failed-'));
    file = path.join(dir, 'failed-unlocks.json');
    failed = new FailedUnlockFile(() => file);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('counts per vault, also several at once, and does not name the vault in the file', async () => {
    await Promise.all([failed.add(A, at), failed.add(A, at), failed.add(B, at)]);
    expect(await failed.read(A)).toEqual({ count: 2, times: [at, at] });
    expect(await failed.read(B)).toEqual({ count: 1, times: [at] });
    expect(readFileSync(file, 'utf8')).not.toMatch(/Home servers/);
    await failed.remove(A);
    expect(await failed.read(A)).toBeNull();
    expect((await failed.read(B))?.count).toBe(1);
  });

  it('counts on after the last times it keeps', async () => {
    for (let i = 0; i < 130; i++) await failed.add(A, event(i).at);
    const entry = (await failed.read(A))!;
    expect(entry.count).toBe(130);
    expect(entry.times).toHaveLength(100);
    expect(entry.times.at(-1)).toBe(event(129).at);
  });

  it('follows a renamed vault', async () => {
    await failed.add(A, at);
    await failed.rename(A, B);
    expect(await failed.read(A)).toBeNull();
    expect((await failed.read(B))?.count).toBe(1);
  });

  it('ignores a damaged or edited file', async () => {
    for (const text of ['{', 'null', '[]', '{"x":{"count":"9"}}']) {
      writeFileSync(file, text);
      expect(await failed.read(A), text).toBeNull();
    }
    await failed.add(A, at);
    const saved = JSON.parse(readFileSync(file, 'utf8')) as Record<string, { times: unknown[] }>;
    Object.values(saved)[0].times.push('<b>not a time</b>', 7);
    writeFileSync(file, JSON.stringify(saved));
    expect((await failed.read(A))?.times).toEqual([at]);
  });

  it('says how many', () => {
    expect(failedUnlocksText(1)).toMatch(/^1 failed unlock since your last visit/);
    expect(failedUnlocksText(3)).toMatch(/^3 failed unlocks since your last visit/);
  });
});
