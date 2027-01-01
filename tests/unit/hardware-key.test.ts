import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Hardware-key unlock data (#4377): stored with safeStorage's async API only. The deprecated
// sync calls (removed in Electron 46) throw here, so any leftover use fails the test.
const fake = vi.hoisted(() => ({
  userData: '',
  available: true,
  /** Encrypting works, but what comes out can't be read again. */
  broken: false,
  /** Key "generation" the fake OS encryptor uses; files from an older one ask for re-encryption. */
  generation: 2,
}));

vi.mock('electron', () => {
  const removed = () => {
    throw new Error('sync safeStorage API used');
  };
  return {
    app: { getPath: () => fake.userData },
    safeStorage: {
      isEncryptionAvailable: removed,
      encryptString: removed,
      decryptString: removed,
      isAsyncEncryptionAvailable: async () => fake.available,
      encryptStringAsync: async (text: string) =>
        Buffer.from(`${fake.broken ? 'lost' : `v${fake.generation}`}:${Buffer.from(text).toString('base64')}`),
      decryptStringAsync: async (encrypted: Buffer) => {
        const [tag, body] = encrypted.toString().split(':');
        // Encrypted with a key that Windows can no longer open (#9028)
        if (tag === 'lost') throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptStringAsync.');
        return {
          result: Buffer.from(body, 'base64').toString(),
          shouldReEncrypt: tag !== `v${fake.generation}`,
        };
      },
    },
  };
});

import { getStoreDir, hardwareKeyManager } from '../../src/main/hardware-key/index';
import { OLD_OS_KEYS_FILE } from '../../src/main/hardware-key/old-os-keys';
import { noteOsKeyAtStart, waitForSavedOsKey } from '../../src/main/hardware-key/os-key';
import {
  folderHash,
  isPathRecordFor,
  legacyRecordId,
  ownOnlyFileName,
  recordCandidates,
  recordFileNames,
  recordId,
} from '../../src/main/hardware-key/record-names';

const prf = Buffer.alloc(32, 7);
const dbKey = Buffer.alloc(32, 42);
const info = {
  credentialId: 'cred-1',
  prfSalt: Buffer.alloc(32, 1).toString('base64'),
  rpId: 'localhost',
  userHandle: 'user-1',
  passwordless: true,
};

const setup = (vaultId = 'Vault') =>
  hardwareKeyManager.setup({ vaultId, dbKey: Buffer.from(dbKey), prfOutput: Buffer.from(prf), ...info });

/** What Electron leaves in the profile on Windows once its key is saved (#8864). */
const saveOsKey = (key = 'RFBBUEk=') =>
  writeFileSync(path.join(fake.userData, 'Local State'), JSON.stringify({ os_crypt: { encrypted_key: key } }));
/** The app has been running long enough to know that the saved key is the one in use. */
const longAgo = () => noteOsKeyAtStart(fake.userData, -Infinity);

beforeEach(() => {
  fake.userData = mkdtempSync(path.join(tmpdir(), 'nexus-hwkey-'));
  fake.available = true;
  fake.generation = 2;
  fake.broken = false;
  saveOsKey();
  longAgo();
});

afterEach(() => {
  rmSync(fake.userData, { recursive: true, force: true });
});

describe('hardware-key store', () => {
  it('stores the unlock data encrypted and unwraps the vault key with the same PRF output', async () => {
    await setup();

    expect(hardwareKeyManager.isSetup('Vault')).toBe(true);
    expect(readdirSync(getStoreDir())).toEqual(['Vault.hwkey']); // no .tmp left behind
    expect(readFileSync(path.join(getStoreDir(), 'Vault.hwkey'), 'utf8')).not.toContain('cred-1');
    await expect(hardwareKeyManager.getCredentialInfo('Vault')).resolves.toEqual({ ...info, userVerification: 'preferred' });
    expect(await hardwareKeyManager.unwrapDbKey('Vault', Buffer.from(prf))).toEqual(dbKey);
  });

  it('keeps the user-verification mode a credential was enrolled with (#6042)', async () => {
    // Records from before #6042 carry no mode: they were enrolled with "preferred".
    await expect(hardwareKeyManager.getCredentialInfo('Vault')).resolves.toBeNull();
    await setup('Old');
    await expect(hardwareKeyManager.getCredentialInfo('Old')).resolves.toMatchObject({
      userVerification: 'preferred',
    });

    await hardwareKeyManager.setup({
      vaultId: 'Mac',
      dbKey: Buffer.from(dbKey),
      prfOutput: Buffer.from(prf),
      ...info,
      userVerification: 'discouraged',
    });
    await expect(hardwareKeyManager.getCredentialInfo('Mac')).resolves.toEqual({
      ...info,
      userVerification: 'discouraged',
    });
    expect(await hardwareKeyManager.unwrapDbKey('Mac', Buffer.from(prf))).toEqual(dbKey);
  });

  it('refuses a different PRF output', async () => {
    await setup();
    await expect(hardwareKeyManager.unwrapDbKey('Vault', Buffer.alloc(32, 8))).rejects.toThrow(
      'Hardware key did not produce the expected secret',
    );
  });

  it('re-encrypts data written under an older OS key and still unlocks', async () => {
    fake.generation = 1;
    await setup();
    const file = path.join(getStoreDir(), 'Vault.hwkey');
    expect(readFileSync(file, 'utf8').startsWith('v1:')).toBe(true);

    fake.generation = 2;
    expect(await hardwareKeyManager.unwrapDbKey('Vault', Buffer.from(prf))).toEqual(dbKey);
    expect(readFileSync(file, 'utf8').startsWith('v2:')).toBe(true);
    await expect(hardwareKeyManager.getCredentialInfo('Vault')).resolves.toEqual({ ...info, userVerification: 'preferred' });
  });

  it('reports a missing or unreadable store', async () => {
    await expect(hardwareKeyManager.getCredentialInfo('Nope')).resolves.toBeNull();
    await expect(hardwareKeyManager.unwrapDbKey('Nope', Buffer.from(prf))).rejects.toThrow(
      'Hardware key is not set up for this vault.',
    );

    mkdirSync(getStoreDir(), { recursive: true });
    writeFileSync(path.join(getStoreDir(), 'Bad.hwkey'), `v2:${Buffer.from('not json').toString('base64')}`);
    await expect(hardwareKeyManager.getCredentialInfo('Bad')).resolves.toBeNull();
  });

  it('fails clearly when OS encryption is not available', async () => {
    fake.available = false;
    await expect(setup()).rejects.toThrow('OS encryption is not available');
    expect(existsSync(path.join(fake.userData, 'hwkey-store', 'Vault.hwkey'))).toBe(false);

    fake.available = true;
    await setup();
    fake.available = false;
    await expect(hardwareKeyManager.getCredentialInfo('Vault')).rejects.toThrow('OS encryption is not available');
  });

  // #8864: a key that only exists in memory is gone after a crash, and the record with it.
  it('waits on Windows until the encryption key is on disk', async () => {
    const state = path.join(fake.userData, 'Local State');
    let done = false;
    writeFileSync(state, '{"os_crypt":{"audit_enabled":true}}');
    noteOsKeyAtStart(fake.userData);
    const waiting = waitForSavedOsKey(fake.userData, 'win32').then(() => (done = true));
    await new Promise((r) => setTimeout(r, 250));
    expect(done).toBe(false);
    writeFileSync(state, '{"os_crypt":{"encr'); // half written
    await new Promise((r) => setTimeout(r, 250));
    expect(done).toBe(false);
    saveOsKey();
    await waiting;
    expect(done).toBe(true);
  });

  it('gives up with a clear message when the key is never saved, and waits for nothing elsewhere', async () => {
    rmSync(path.join(fake.userData, 'Local State'));
    await expect(waitForSavedOsKey(fake.userData, 'win32', 150)).rejects.toThrow('Nothing was changed');
    await expect(waitForSavedOsKey(fake.userData, 'darwin', 150)).resolves.toBeUndefined();
  });

  // #9028: Windows couldn't open the saved key, so Electron made another one and saves that later.
  it('does not take the key that was on disk at the start for the one in use', async () => {
    noteOsKeyAtStart(fake.userData);
    await expect(waitForSavedOsKey(fake.userData, 'win32', 250)).rejects.toThrow('Nothing was changed');
    let done = false;
    const waiting = waitForSavedOsKey(fake.userData, 'win32').then(() => (done = true));
    await new Promise((r) => setTimeout(r, 250));
    expect(done).toBe(false);
    saveOsKey('another');
    await waiting;
    // The same key for longer than Electron needs to save a new one: it was never replaced.
    longAgo();
    await expect(waitForSavedOsKey(fake.userData, 'win32', 0)).resolves.toBeUndefined();
  });

  it('a file that could not be read at the start proves nothing', async () => {
    writeFileSync(path.join(fake.userData, 'Local State'), '{"os_crypt":{"encr');
    noteOsKeyAtStart(fake.userData);
    saveOsKey();
    await expect(waitForSavedOsKey(fake.userData, 'win32', 250)).rejects.toThrow('Nothing was changed');
  });

  it('keeps the record there is when a new one would not be readable', async () => {
    await setup();
    const file = path.join(getStoreDir(), 'Vault.hwkey');
    const before = readFileSync(file);
    fake.broken = true;
    await expect(hardwareKeyManager.requireStorage()).rejects.toThrow("it wasn't stored");
    await expect(setup()).rejects.toThrow("it wasn't stored");
    expect(readFileSync(file)).toEqual(before);
    expect(readdirSync(getStoreDir())).toEqual(['Vault.hwkey']);
  });

  it('says in plain words that a record can no longer be read, and keeps it', async () => {
    const vault = path.join(fake.userData, 'Work.db');
    const file = path.join(getStoreDir(), `${recordId(vault)}.hwkey`);
    await expect(hardwareKeyManager.status(vault)).resolves.toEqual({ state: 'none', passwordless: false, shared: false });
    await setup(recordId(vault));
    await expect(hardwareKeyManager.status(vault)).resolves.toEqual({ state: 'ready', passwordless: true, shared: false });

    writeFileSync(file, 'lost:x');
    await expect(hardwareKeyManager.unwrapDbKey(recordId(vault), Buffer.from(prf))).rejects.toThrow(
      "Nexus can't read this vault's hardware key data",
    );
    const problem = expect.stringContaining('Nothing was deleted');
    await expect(hardwareKeyManager.status(vault)).resolves.toEqual({ state: 'unreadable', passwordless: true, shared: false, problem });
    writeFileSync(`${vault}.salt`, 'salt');
    await expect(hardwareKeyManager.status(vault)).resolves.toEqual({ state: 'unreadable', passwordless: false, shared: false, problem });
    // A record of another vault without a password doesn't take this one's password field away.
    await setup(recordId(vault));
    await expect(hardwareKeyManager.status(vault)).resolves.toEqual({ state: 'ready', passwordless: false, shared: false });
    writeFileSync(file, 'lost:x');
    expect(readFileSync(file, 'utf8')).toBe('lost:x');
  });

  it('clear removes the unlock data', async () => {
    await setup();
    hardwareKeyManager.clear('Vault');
    expect(hardwareKeyManager.isSetup('Vault')).toBe(false);
  });
});

// #5902: records are named by vault path (file name + a hash of its folder). v0.6.0 named them
// after the file name only, so two vaults called Work in different folders shared one record.
describe('hardware-key record names', () => {
  const a = path.join(path.sep, 'vaults', 'a', 'Work.db');
  const b = path.join(path.sep, 'vaults', 'b', 'Work.db');

  it('names two vaults with the same file name in different folders differently', () => {
    expect(recordId(a)).not.toBe(recordId(b));
    expect(recordId(a)).toMatch(/^Work\.[0-9a-f]{12}$/);
    expect(legacyRecordId(a)).toBe('Work');
    expect(legacyRecordId(b)).toBe('Work');
    expect(recordFileNames(a)).toEqual([`${recordId(a)}.hwkey`, ownOnlyFileName(a)]); // not the shared one
  });

  it('hashes the same folder the same however the path is written', () => {
    expect(folderHash(path.join(path.sep, 'vaults', 'a', '..', 'a', 'Work.db'))).toBe(folderHash(a));
    expect(recordId('/Vaults/Work.db', 'darwin')).toBe(recordId('/VAULTS/Work.db', 'darwin'));
    expect(recordId('/vaults/Work.db', 'linux')).not.toBe(recordId('/VAULTS/Work.db', 'linux'));
    // Only the folder counts: a rename in the same folder keeps the hash.
    expect(folderHash(a)).toBe(folderHash(path.join(path.dirname(a), 'Office.db')));
  });

  it('recognises path-named records for a file name, and nothing else', () => {
    expect(isPathRecordFor(`${recordId(a)}.hwkey`, 'Work')).toBe(true);
    expect(isPathRecordFor('Work.hwkey', 'Work')).toBe(false);
    expect(isPathRecordFor(`${recordId(a)}.hwkey`, 'Wor')).toBe(false);
    expect(isPathRecordFor('Work.notahash1234.hwkey', 'Work')).toBe(false);
    expect(isPathRecordFor(`Work.${recordId(a)}.hwkey`, 'Work')).toBe(false);
  });

  it('looks up the own record, then the old file-name one, then a lone record from another folder', () => {
    const own = `${recordId(a)}.hwkey`;
    const other = `${recordId(b)}.hwkey`;
    const third = `${recordId(path.join(path.sep, 'vaults', 'c', 'Work.db'))}.hwkey`;
    expect(recordCandidates(a, [])).toEqual([]);
    expect(recordCandidates(a, ['Home.hwkey', other.replace('Work', 'Home')])).toEqual([]);
    expect(recordCandidates(a, [own, 'Work.hwkey', other])).toEqual([recordId(a), 'Work', recordId(b)]);
    expect(recordCandidates(a, ['Work.hwkey'])).toEqual(['Work']);
    // The vault folder moved: the record from the old folder is the only one for that name.
    expect(recordCandidates(a, [other])).toEqual([recordId(b)]);
    // Two other folders: no telling which one is this vault's, so neither.
    expect(recordCandidates(a, [other, third])).toEqual([]);
  });
});

describe('hardware-key records by vault path (#5902)', () => {
  const vaultsA = () => path.join(fake.userData, 'folder-a');
  const vaultsB = () => path.join(fake.userData, 'folder-b');
  const storeFile = (id: string) => path.join(getStoreDir(), `${id}.hwkey`);
  const setupFor = (vaultPath: string, key: Buffer, prfOutput: Buffer, credentialId: string) =>
    hardwareKeyManager.setup({
      vaultId: hardwareKeyManager.ownRecordId(vaultPath),
      dbKey: Buffer.from(key),
      prfOutput: Buffer.from(prfOutput),
      ...info,
      credentialId,
    });

  it('keeps one record per vault for two vaults called Work in different folders', async () => {
    const workA = path.join(vaultsA(), 'Work.db');
    const workB = path.join(vaultsB(), 'Work.db');
    const keyA = Buffer.alloc(32, 1);
    const keyB = Buffer.alloc(32, 2);
    const prfA = Buffer.alloc(32, 3);
    const prfB = Buffer.alloc(32, 4);

    await setupFor(workA, keyA, prfA, 'cred-a');
    await setupFor(workB, keyB, prfB, 'cred-b'); // used to replace A's record

    expect(readdirSync(getStoreDir()).sort()).toEqual([`${recordId(workA)}.hwkey`, `${recordId(workB)}.hwkey`].sort());
    const idA = await hardwareKeyManager.findRecord(workA);
    const idB = await hardwareKeyManager.findRecord(workB);
    expect(idA).toBe(recordId(workA));
    expect(idB).toBe(recordId(workB));
    expect((await hardwareKeyManager.getCredentialInfo(idA!))?.credentialId).toBe('cred-a');
    expect((await hardwareKeyManager.getCredentialInfo(idB!))?.credentialId).toBe('cred-b');
    expect(await hardwareKeyManager.unwrapDbKey(idA!, prfA)).toEqual(keyA);
    expect(await hardwareKeyManager.unwrapDbKey(idB!, prfB)).toEqual(keyB);
    // Each one's PRF output fails on the other's record.
    await expect(hardwareKeyManager.unwrapDbKey(idA!, prfB)).rejects.toThrow();

    // Removing B's key leaves A's.
    mkdirSync(vaultsB());
    writeFileSync(workB, Buffer.alloc(32, 2));
    writeFileSync(`${workB}.salt`, 'salt');
    await hardwareKeyManager.removeForVault(workB);
    expect(await hardwareKeyManager.findRecord(workB)).toBeNull(); // not the lone record elsewhere
    expect(await hardwareKeyManager.findRecord(workA)).toBe(recordId(workA));
    expect(readdirSync(getStoreDir()).sort()).toEqual([`${recordId(workA)}.hwkey`, ownOnlyFileName(workB)].sort());
  });

  it('migrates a v0.6.0 record on unlock and drops the old one only after the new one has unlocked', async () => {
    const work = path.join(vaultsA(), 'Work.db');
    await setup('Work'); // what v0.6.0 wrote: hwkey-store/Work.hwkey
    const legacyBytes = readFileSync(storeFile('Work'));

    // First unlock: found under the old name, copied to the new one, old one kept.
    const first = await hardwareKeyManager.findRecord(work);
    expect(first).toBe('Work');
    expect(await hardwareKeyManager.unwrapDbKey(first!, Buffer.from(prf))).toEqual(dbKey);
    await hardwareKeyManager.settleAfterUnlock(work, first!);
    expect(readdirSync(getStoreDir()).sort()).toEqual([`${recordId(work)}.hwkey`, 'Work.hwkey'].sort());
    expect(readFileSync(storeFile('Work'))).toEqual(legacyBytes);

    // Second unlock: the new record opens the vault, so the old one goes.
    const second = await hardwareKeyManager.findRecord(work);
    expect(second).toBe(recordId(work));
    expect(await hardwareKeyManager.unwrapDbKey(second!, Buffer.from(prf))).toEqual(dbKey);
    await hardwareKeyManager.settleAfterUnlock(work, second!);
    expect(readdirSync(getStoreDir())).toEqual([`${recordId(work)}.hwkey`]);
    // A v0.6.0 record carries no user-verification mode (#6042): it still reads as "preferred".
    await expect(hardwareKeyManager.getCredentialInfo(second!)).resolves.toEqual({
      ...info,
      userVerification: 'preferred',
    });
  });

  it('keeps an old record that holds other data (another vault of the same name may use it)', async () => {
    const work = path.join(vaultsA(), 'Work.db');
    await setup('Work'); // another folder's Work, never migrated
    await setupFor(work, Buffer.alloc(32, 9), Buffer.alloc(32, 5), 'cred-own');
    const id = await hardwareKeyManager.findRecord(work);
    expect(id).toBe(recordId(work));
    await hardwareKeyManager.settleAfterUnlock(work, id!);
    expect(existsSync(storeFile('Work'))).toBe(true);
    await hardwareKeyManager.removeForVault(work);
    expect(existsSync(storeFile('Work'))).toBe(true);
    expect(existsSync(storeFile(recordId(work)))).toBe(false);
  });

  it('a new vault with a password is not offered the key of another one, a moved vault is (#9141)', async () => {
    const work = path.join(vaultsA(), 'Work.db');
    mkdirSync(vaultsA());
    writeFileSync(work, Buffer.alloc(32, 1));
    writeFileSync(`${work}.salt`, 'salt');
    await setupFor(path.join(vaultsB(), 'Work.db'), dbKey, prf, 'cred-b');

    // Not known to be new: it may have been moved here, so it is offered, and marked as shared.
    await expect(hardwareKeyManager.status(work)).resolves.toEqual({ state: 'ready', passwordless: false, shared: true });
    await hardwareKeyManager.noteOwnOnly(work);
    expect(await hardwareKeyManager.findRecord(work)).toBeNull();
    await setup('Work');
    expect(await hardwareKeyManager.findRecord(work)).toBeNull();

    // Another vault's file in its place: its key is offered, whatever was noted before.
    writeFileSync(work, Buffer.alloc(32, 7));
    expect(await hardwareKeyManager.findRecord(work)).toBe('Work');
  });

  it('removing a key keeps an old record with the same data (#9140)', async () => {
    const work = path.join(vaultsA(), 'Work.db');
    await setup('Work');
    writeFileSync(storeFile(recordId(work)), readFileSync(storeFile('Work'))); // renamed away and back
    await hardwareKeyManager.removeForVault(work);
    expect(existsSync(storeFile(recordId(work)))).toBe(false);
    expect(existsSync(storeFile('Work'))).toBe(true);
  });

  it('copies nothing and keeps the old record when the unlock fails', async () => {
    const work = path.join(vaultsA(), 'Work.db');
    await setup('Work');
    const id = await hardwareKeyManager.findRecord(work);
    await expect(hardwareKeyManager.unwrapDbKey(id!, Buffer.alloc(32, 8))).rejects.toThrow();
    expect(readdirSync(getStoreDir())).toEqual(['Work.hwkey']);
  });

  it('finds the record after the vault folder moved, and copies it to the new folder name', async () => {
    const oldPath = path.join(vaultsA(), 'Work.db');
    const newPath = path.join(vaultsB(), 'Work.db');
    await setupFor(oldPath, dbKey, prf, 'cred-1');
    const id = await hardwareKeyManager.findRecord(newPath);
    expect(id).toBe(recordId(oldPath));
    await hardwareKeyManager.settleAfterUnlock(newPath, id!);
    // The old folder's record stays: a copy of the vault may still be there.
    expect(readdirSync(getStoreDir()).sort()).toEqual([`${recordId(oldPath)}.hwkey`, `${recordId(newPath)}.hwkey`].sort());
    expect(await hardwareKeyManager.unwrapDbKey(recordId(newPath), Buffer.from(prf))).toEqual(dbKey);
  });

  it('two vaults of one name and one v0.6.0 record: removing it from one leaves it to the other (#9105)', async () => {
    const workA = path.join(vaultsA(), 'Work.db');
    const workB = path.join(vaultsB(), 'Work.db');
    for (const dir of [vaultsA(), vaultsB()]) mkdirSync(dir);
    for (const vault of [workA, workB]) {
      writeFileSync(vault, Buffer.alloc(32, vault === workA ? 1 : 2));
      writeFileSync(`${vault}.salt`, 'salt');
    }
    await setup('Work');
    const bytes = readFileSync(storeFile('Work'));

    await hardwareKeyManager.removeForVault(workA);
    expect(await hardwareKeyManager.findRecord(workA)).toBeNull();
    await expect(hardwareKeyManager.status(workA)).resolves.toEqual({ state: 'none', passwordless: false, shared: false });
    expect(await hardwareKeyManager.findRecord(workB)).toBe('Work');
    expect(readFileSync(storeFile('Work'))).toEqual(bytes);

    // B moves to its own record. A still looks at neither.
    await hardwareKeyManager.settleAfterUnlock(workB, 'Work');
    await hardwareKeyManager.settleAfterUnlock(workB, recordId(workB));
    expect(existsSync(storeFile('Work'))).toBe(false);
    expect(await hardwareKeyManager.findRecord(workA)).toBeNull();

    // A new key for A works as usual, and goes again without touching B's.
    await setupFor(workA, dbKey, prf, 'cred-new');
    expect(await hardwareKeyManager.findRecord(workA)).toBe(recordId(workA));
    await hardwareKeyManager.removeForVault(workA);
    expect(await hardwareKeyManager.findRecord(workA)).toBeNull();
    expect(await hardwareKeyManager.findRecord(workB)).toBe(recordId(workB));

    // Without a master password a record would be the only way in, so it is never hidden.
    rmSync(`${workA}.salt`);
    expect(await hardwareKeyManager.findRecord(workA)).toBe(recordId(workB));
  });
});

describe('the key that Windows can no longer open (#9142)', () => {
  const KEY = Buffer.from('DPAPI old key').toString('base64');
  const NEXT = Buffer.from('DPAPI next key').toString('base64');
  const file = () => path.join(getStoreDir(), OLD_OS_KEYS_FILE);
  const kept = () =>
    existsSync(file())
      ? (JSON.parse(readFileSync(file(), 'utf8')).keys as { key: string; records: string[] }[]).map((k) => [k.key, k.records.length])
      : [];
  const start = (key: string) => {
    saveOsKey(key);
    longAgo();
    return hardwareKeyManager.keepOldOsKey();
  };
  /** A record made with a key that is gone. */
  const lost = (name: string) => {
    mkdirSync(getStoreDir(), { recursive: true });
    writeFileSync(path.join(getStoreDir(), `${name}.hwkey`), `lost:${name}`);
  };
  const vault = (name: string) => path.join(fake.userData, `${name}.db`);

  it('is not copied without records, or while they can be read', async () => {
    await start(KEY);
    expect(existsSync(getStoreDir())).toBe(false);
    await setup();
    await start(KEY);
    expect(readdirSync(getStoreDir())).toEqual(['Vault.hwkey']);
  });

  it('is copied as it was saved, once, and the next one is kept next to it only when it is needed', async () => {
    lost('A');
    await start(KEY);
    expect(kept()).toEqual([[KEY, 1]]);
    // The new key has no record of its own that can't be read.
    await setup('B');
    await start(NEXT);
    await start(NEXT);
    expect(kept()).toEqual([[KEY, 1]]);
    // Now that one is lost too.
    lost('B');
    await start(NEXT);
    expect(kept()).toEqual([[KEY, 1], [NEXT, 1]]);
    expect(readdirSync(getStoreDir()).sort()).toEqual(['A.hwkey', 'B.hwkey', OLD_OS_KEYS_FILE]);
  });

  it('goes again when the saved key reads the records after all', async () => {
    lost('A');
    await start(KEY);
    await setup('A');
    writeFileSync(file(), JSON.stringify({ keys: [{ key: KEY, records: ['gone'] }] }));
    await start(KEY);
    expect(existsSync(file())).toBe(false);
  });

  it('copies nothing that Windows did not protect, and nothing when there is no saved key', async () => {
    lost('A');
    await start(Buffer.from('a bare key').toString('base64'));
    await start('');
    writeFileSync(path.join(fake.userData, 'Local State'), '{');
    longAgo();
    await hardwareKeyManager.keepOldOsKey();
    expect(existsSync(file())).toBe(false);
  });

  it('stays through a rename and while another record needs it, and goes with the last one', async () => {
    lost('A');
    lost(recordId(vault('B')));
    await start(KEY);
    expect(kept()).toEqual([[KEY, 2]]);
    renameSync(path.join(getStoreDir(), 'A.hwkey'), path.join(getStoreDir(), 'C.hwkey'));
    await hardwareKeyManager.dropOldOsKeys();
    expect(kept()).toEqual([[KEY, 2]]);

    writeFileSync(vault('B'), Buffer.alloc(32, 1));
    await hardwareKeyManager.removeForVault(vault('B')); // Remove Key
    expect(kept()).toEqual([[KEY, 1]]);
    writeFileSync(`${file()}.tmp`, 'cut off');
    await setup('C'); // Add Key Again
    expect(readdirSync(getStoreDir()).filter((f) => f.startsWith(OLD_OS_KEYS_FILE))).toEqual([]);
  });

  it('a start clears up after records that were deleted outside Nexus', async () => {
    lost('A');
    await start(KEY);
    rmSync(path.join(getStoreDir(), 'A.hwkey'));
    await start(NEXT);
    expect(existsSync(file())).toBe(false);
  });
});
