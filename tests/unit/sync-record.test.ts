import { describe, expect, it } from 'vitest';
import {
  compare,
  decide,
  parseRecord,
  withBase,
  withSent,
  type LocalInfo,
  type RemoteFile,
  type SyncMark,
  type SyncRecord,
} from '../../src/main/sync/sync-record';

// Who changed what since the last sync, and what follows from it (#7510).
const mark = (n: number, digest = `d${n}`): SyncMark => ({ id: `m${n}`, generation: n, digest, hash: `h${n}` });
const local = (digest: string, record: SyncRecord | null, generation = 0, empty = false): LocalInfo => ({
  createdAt: 'A',
  generation,
  record,
  digest,
  empty,
});
const remote = (digest: string, record: SyncRecord | null, generation: number, createdAt = 'A'): RemoteFile => ({
  hash: `file-${digest}-${generation}`,
  info: { createdAt, generation, record },
  digest,
});
const view = ({ state, localChanged }: ReturnType<typeof compare>) => [state, localChanged];

describe('compare', () => {
  const synced: SyncRecord = { base: mark(3), sent: [] };

  it('knows its own last upload, also when nobody told it that it arrived', () => {
    expect(view(compare(local('d3', synced, 3), { hash: 'h3', info: null, digest: null }))).toEqual(['same', false]);
    expect(view(compare(local('mine', synced, 3), { hash: 'h3', info: null, digest: null }))).toEqual(['same', true]);
    const lost: SyncRecord = { base: mark(3), sent: [mark(4)] };
    const arrived = remote('d4', { base: mark(3), sent: [{ ...mark(4), hash: null }] }, 4);
    const seen = compare(local('d4', lost, 4), arrived);
    expect(view(seen)).toEqual(['same', false]);
    expect(seen.mark).toMatchObject({ id: 'm4', hash: arrived.hash });
  });

  it('tells a change there from a change here', () => {
    const other = remote('theirs', { base: mark(3), sent: [{ ...mark(4, 'theirs'), id: 'other' }] }, 4);
    expect(view(compare(local('d3', synced, 3), other))).toEqual(['changed', false]);
    expect(view(compare(local('mine', synced, 3), other))).toEqual(['changed', true]);
  });

  it('sees that another device built on an upload that was never confirmed here', () => {
    const lost: SyncRecord = { base: mark(3), sent: [mark(4)] };
    const built = remote('theirs', { base: mark(4), sent: [{ ...mark(5, 'theirs'), id: 'other' }] }, 5);
    expect(view(compare(local('d4', lost, 4), built))).toEqual(['changed', false]);
    // One that replaced that upload without having it is a conflict.
    const replaced = remote('theirs', { base: mark(3), sent: [{ ...mark(5, 'theirs'), id: 'other' }] }, 5);
    expect(view(compare(local('d4', lost, 4), replaced))).toEqual(['changed', true]);
  });

  it('asks nothing when both hold the same', () => {
    expect(view(compare(local('x', null), remote('x', null, 2)))).toEqual(['same', false]);
  });

  it('knows an older copy, another vault and a file that will not open', () => {
    expect(view(compare(local('d3', synced, 3), remote('old', null, 2)))).toEqual(['older', false]);
    const foreign = compare(local('d3', synced, 3), remote('x', null, 9, 'B'));
    expect([foreign.state, foreign.adoptable]).toEqual(['different', false]);
    const fresh = compare(local('', null, 0, true), remote('x', null, 9, 'B'));
    expect([fresh.state, fresh.localChanged, fresh.adoptable]).toEqual(['different', false, true]);
    expect(compare(local('d3', synced, 3), { hash: '?', info: null, digest: null }).state).toBe('unreadable');
  });

  it('a vault last synced by an older version can only go by the generation', () => {
    expect(view(compare(local('mine', null, 3), remote('theirs', null, 3)))).toEqual(['same', true]);
    expect(view(compare(local('mine', null, 3), remote('theirs', null, 4)))).toEqual(['changed', true]);
    expect(view(compare(local('mine', null, 3), remote('theirs', null, 2)))).toEqual(['older', true]);
  });
});

describe('decide', () => {
  const at = (state: ReturnType<typeof compare>['state'], localChanged: boolean) => ({ state, localChanged, adoptable: true });

  it('never lets a pull replace changes without a question or the setting', () => {
    for (const state of ['same', 'changed'] as const) {
      expect(decide('pull', at(state, true), 'ask')).toBe('ask');
      expect(decide('pull', at(state, true), 'keep_local')).toBe('keep');
      expect(decide('pull', at(state, true), 'keep_remote')).toBe('pull');
    }
    expect(decide('pull', at('changed', false), 'ask')).toBe('pull');
    expect(decide('pull', at('same', false), 'ask')).toBe('nothing');
    expect(decide('pull', at('different', true), 'keep_remote')).toBe('ask');
  });

  it('never lets a push replace what another device did without a question or the setting', () => {
    expect(decide('push', at('changed', true), 'ask')).toBe('ask');
    expect(decide('push', at('changed', true), 'keep_local')).toBe('push');
    expect(decide('push', at('changed', true), 'keep_remote')).toBe('pull');
    expect(decide('push', at('changed', false), 'keep_local')).toBe('ask');
    expect(decide('push', at('different', true), 'keep_local')).toBe('ask');
    expect(decide('push', at('unreadable', true), 'keep_local')).toBe('ask');
    expect(decide('push', at('same', true), 'ask')).toBe('push');
    expect(decide('push', at('none', true), 'ask')).toBe('push');
  });

  it('by itself it goes either way, and at launch only brings changes in', () => {
    expect(decide('auto', at('changed', false), 'ask')).toBe('pull');
    expect(decide('auto', at('same', true), 'ask')).toBe('push');
    expect(decide('auto', at('changed', true), 'ask')).toBe('ask');
    expect(decide('launch', at('same', true), 'ask')).toBe('nothing');
    expect(decide('launch', at('changed', false), 'ask')).toBe('pull');
  });
});

describe('the marks', () => {
  it('a confirmed upload becomes the base and later ones stay open', () => {
    const record = [mark(2), mark(3), mark(4)].reduce(withSent, { base: mark(1), sent: [] } as SyncRecord);
    expect(withBase(record, mark(3))).toEqual({ base: mark(3), sent: [mark(4)] });
  });

  it('reads back what was stored, and nothing else', () => {
    const record = { base: mark(1), sent: [mark(2)] };
    expect(parseRecord(JSON.stringify(record))).toEqual(record);
    for (const bad of [null, '', 'no json', '{"base":{"id":1}}', '[]']) expect(parseRecord(bad)).toBeNull();
  });
});
