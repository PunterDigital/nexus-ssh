/**
 * What both sides of a sync know about each other, and what to do about it (#7510).
 *
 * Every upload gets a mark: a random id, its generation, and a digest of what the vault held. The
 * marks are kept in the vault, and the uploaded file carries its own. So a device can tell its
 * own last upload from a change by another device, also after a restart, and it can tell whether
 * anything was edited here since. Pure logic, unit-tested in tests/unit/sync-record.test.ts.
 */

import type { ConflictResolution } from '@shared/types';

export interface SyncMark {
  id: string;
  generation: number;
  /** The digest of the vault's content at that upload (VaultContent, with its salt). */
  digest: string;
  /** SHA-256 of the uploaded file. The file can't hold its own, so a pull fills it in. */
  hash: string | null;
}

export interface SyncRecord {
  /** The last sync both sides agreed on. */
  base: SyncMark | null;
  /** Uploads started since then, newest last. Any of them may have arrived. */
  sent: SyncMark[];
}

/** What a vault file says about itself (its `app_meta`). */
export interface VaultFileInfo {
  /** `created_at`, set once when the vault was created: the vault's identity. */
  createdAt: string | null;
  /** `sync_generation`: 0 until the first push, then higher on every push. */
  generation: number;
  /** Null in a vault that hasn't synced since marks exist. */
  record?: SyncRecord | null;
}

/** Locking a vault adds one each time, also when there turns out to be nothing to upload. */
const MAX_SENT = 100;
const NO_RECORD: SyncRecord = { base: null, sent: [] };

function asMark(value: unknown): SyncMark | null {
  const m = value as SyncMark | null;
  return m && typeof m.id === 'string' && Number.isInteger(m.generation) && typeof m.digest === 'string'
    ? { id: m.id, generation: m.generation, digest: m.digest, hash: typeof m.hash === 'string' ? m.hash : null }
    : null;
}

export function parseRecord(text: string | null): SyncRecord | null {
  if (!text) return null;
  try {
    const raw = JSON.parse(text) as { base?: unknown; sent?: unknown[] };
    const sent = (Array.isArray(raw.sent) ? raw.sent : []).map(asMark).filter((m) => m !== null);
    const base = asMark(raw.base);
    return base || sent.length > 0 ? { base, sent } : null;
  } catch {
    return null;
  }
}

/**
 * The marks this vault goes by. One that last synced before marks existed only knows its
 * generation: that one stands in for the last sync, with nothing known about its content.
 */
export function recordOf(info: VaultFileInfo): SyncRecord {
  if (info.record) return info.record;
  if (info.generation === 0) return NO_RECORD;
  return { base: { id: generationId(info.generation), generation: info.generation, digest: '', hash: null }, sent: [] };
}

export const generationId = (generation: number) => `generation-${generation}`;

/** The newest generation both sides are known to have had (an upload may not have arrived). */
export const confirmedGeneration = (info: VaultFileInfo): number =>
  recordOf(info).base?.generation ?? 0;

/** The mark of the upload that made this file, unless something changed the file since. */
export function ownMark(info: VaultFileInfo): SyncMark | null {
  const mark = info.record?.sent.at(-1) ?? info.record?.base ?? null;
  return mark && mark.generation === info.generation ? mark : null;
}

/** Every sync this vault knows of, newest first. */
export const allMarks = ({ base, sent }: SyncRecord): SyncMark[] => [
  ...[...sent].reverse(),
  ...(base ? [base] : []),
];

/** The record with one more upload started (or the same one again, now with its hash). */
export function withSent({ base, sent }: SyncRecord, mark: SyncMark): SyncRecord {
  return { base, sent: [...sent.filter((m) => m.id !== mark.id), mark].slice(-MAX_SENT) };
}

/** The record once `mark` turned out to be what both sides have; later uploads stay open. */
export function withBase({ sent }: SyncRecord, mark: SyncMark): SyncRecord {
  const at = sent.findIndex((m) => m.id === mark.id);
  return { base: mark, sent: at === -1 ? [] : sent.slice(at + 1) };
}

/**
 * The synced copy, seen from here:
 *  none        there is none
 *  same        the one this vault last synced with
 *  changed     another device synced since
 *  older       an earlier one than the last sync
 *  different   another vault
 *  unreadable  it doesn't open with this vault's password or key
 */
export type RemoteState = 'none' | 'same' | 'changed' | 'older' | 'different' | 'unreadable';

export interface RemoteFile {
  hash: string;
  /** Null when the file doesn't open. */
  info: VaultFileInfo | null;
  digest: string | null;
}

export interface Comparison {
  state: RemoteState;
  /** Something was edited here that the synced copy doesn't have (or that can't be told). */
  localChanged: boolean;
  /** Another vault can only replace one that never synced (pull-check.ts). */
  adoptable: boolean;
  /** For `same`: the sync both sides have. */
  mark: SyncMark | null;
}

export type LocalInfo = VaultFileInfo & { digest: string; empty: boolean };

export function compare(local: LocalInfo, remote: RemoteFile | null): Comparison {
  const record = recordOf(local);
  const marks = allMarks(record);
  const known = confirmedGeneration(local);
  /** Edited since `since`; without a sync in common, anything in here counts. */
  const changedSince = (since: SyncMark | null | undefined) =>
    since ? local.digest !== since.digest : !local.empty;
  const result = (state: RemoteState, since = record.base): Comparison => ({
    state,
    localChanged: changedSince(since),
    adoptable: !(state === 'different' && known > 0),
    mark: null,
  });
  const same = (mark: SyncMark): Comparison => ({
    state: 'same',
    localChanged: local.digest !== mark.digest,
    adoptable: true,
    mark: { ...mark, hash: remote!.hash },
  });

  if (!remote) return result('none', null);
  const byHash = marks.find((m) => m.hash === remote.hash);
  if (byHash) return same(byHash);
  const { info } = remote;
  if (!info) return result('unreadable');
  if (info.createdAt !== local.createdAt) return result('different');

  const id = ownMark(info)?.id ?? generationId(info.generation);
  // Both hold the same things, however they got there: nothing to ask.
  if (remote.digest === local.digest && info.generation >= known) {
    return same({ id, generation: info.generation, digest: local.digest, hash: remote.hash });
  }
  const byId = marks.find((m) => m.id === id);
  if (byId) return same(byId);

  // The other device may have built on an upload of ours that we never saw confirmed.
  const theirs = new Set(info.record ? allMarks(info.record).map((m) => m.id) : []);
  const common = marks.find((m) => theirs.has(m.id));
  return result(info.generation < known ? 'older' : 'changed', common ?? record.base);
}

/** `launch` is an automatic sync that only brings changes in. */
export type SyncRequest = 'push' | 'pull' | 'auto' | 'launch';
/** `ask`: only the user can say. `keep`: the setting keeps this vault as it is. */
export type SyncAction = 'push' | 'pull' | 'nothing' | 'keep' | 'ask';

export function decide(
  request: SyncRequest,
  { state, localChanged, adoptable }: Pick<Comparison, 'state' | 'localChanged' | 'adoptable'>,
  policy: ConflictResolution,
): SyncAction {
  const byPolicy = (keepLocal: SyncAction): SyncAction =>
    policy === 'keep_local' ? keepLocal : policy === 'keep_remote' ? 'pull' : 'ask';

  if (request === 'launch') {
    const action = decide('auto', { state, localChanged, adoptable }, policy);
    return action === 'push' ? 'nothing' : action;
  }
  if (request === 'pull') {
    if (state === 'none') return 'nothing';
    // The check before the swap refuses these, and says why.
    if (state === 'older' || !adoptable) return 'pull';
    // Its password may have been changed on another device (#7449).
    if (state === 'unreadable') return 'ask';
    if (!localChanged) return state === 'same' ? 'nothing' : 'pull';
    return state === 'different' ? 'ask' : byPolicy('keep');
  }
  switch (state) {
    case 'none':
    case 'older':
      return 'push';
    case 'same':
      return localChanged ? 'push' : 'nothing';
    case 'changed':
      if (localChanged) return byPolicy('push');
      // Nothing of ours to upload: a push would only undo what the other device did.
      return request === 'auto' || policy === 'keep_remote' ? 'pull' : 'ask';
    case 'different':
      return request === 'auto' && !localChanged && adoptable ? 'pull' : 'ask';
    case 'unreadable':
      return 'ask';
  }
}
