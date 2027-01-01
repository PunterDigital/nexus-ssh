import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { removeDirs } from '../fixtures/temp-dirs';

// #9028: Windows can't open the key any more that protects hardware-key data (a password reset, a
// profile from another PC). Electron then makes a new key at the start and saves it ~10 s later.
// The lock screen says what happened, and a new record is stored only once that key is saved: the
// app is ended right after, without a normal quit, and the record must still open the vault.
const userDataDir = mkdtempSync(path.join(tmpdir(), 'nexus-e2e-oskey-'));
const executablePath = process.env.NEXUS_E2E_EXECUTABLE;
const PASSWORD = 'e2e-Os-Key-Password-28!';
const PRF = Buffer.alloc(32, 7).toString('base64');
const credential = { prfSalt: Buffer.alloc(32, 1).toString('base64'), rpId: 'localhost', userHandle: 'user' };
let app: ElectronApplication | undefined;

async function launch(): Promise<Page> {
  app = await electron.launch({
    ...(executablePath ? { executablePath, args: [] } : { args: [path.resolve(__dirname, '../..')] }),
    env: { ...process.env, NEXUS_USE_BUILT_RENDERER: '1', NEXUS_USER_DATA_DIR: userDataDir, NEXUS_TRASH_DIR: path.join(userDataDir, 'trash'), NEXUS_DISABLE_IDLE_LOCK: '1' },
  });
  return app.firstWindow();
}

test.skip(process.platform !== 'win32', 'the key is in the profile on Windows only');
test.afterAll(async () => {
  await app?.close().catch(() => {});
  removeDirs(userDataDir);
});

test('hardware key: Windows lost the key that protects its data', async () => {
  test.setTimeout(240_000);
  const localState = path.join(userDataDir, 'Local State');
  const store = path.join(userDataDir, 'hwkey-store');
  const records = () =>
    Object.fromEntries(readdirSync(store).filter((f) => f.endsWith('.hwkey')).sort().map((f) => [f, readFileSync(path.join(store, f)).toString('hex')]));
  const copies = path.join(store, 'old-os-keys.json');
  const keptKeys = () => (JSON.parse(readFileSync(copies, 'utf8')).keys as { key: string; records: string[] }[]).map((k) => [k.key, k.records.length]);
  const savedKey = () => JSON.parse(readFileSync(localState, 'utf8')).os_crypt.encrypted_key as string;

  let page = await launch();
  await page.getByRole('button', { name: 'Create Your First Vault' }).click();
  await page.getByPlaceholder('My Vault').fill('With Password');
  await page.getByPlaceholder('Choose a strong password').fill(PASSWORD);
  await page.getByPlaceholder('Repeat your password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Create Vault', exact: true }).click();
  await expect(page.getByText('No connections yet')).toBeVisible({ timeout: 30_000 });
  await page.evaluate((p) => window.nexus.hardwareKey.setup(p), { ...credential, credentialId: 'first', prfOutput: PRF });
  await page.evaluate((p) => window.nexus.hardwareKey.createPasswordless(p), {
    ...credential,
    name: 'Key Only',
    credentialId: 'only',
    prfOutput: PRF,
  });
  await app!.close();
  const before = records();
  expect(Object.keys(before)).toHaveLength(2);
  expect(existsSync(copies)).toBe(false); // the saved key works: nothing to keep

  // Something Windows can't open any more
  const state = JSON.parse(readFileSync(localState, 'utf8'));
  const blob = Buffer.from(state.os_crypt.encrypted_key, 'base64');
  for (let i = blob.length - 40; i < blob.length; i++) blob[i] ^= 0x5a;
  const damaged = (state.os_crypt.encrypted_key = blob.toString('base64'));
  writeFileSync(localState, JSON.stringify(state));

  page = await launch();
  const startedAt = Date.now();
  await page.getByRole('button', { name: /^Key Only/ }).click();
  await expect(page.getByText("Nexus can't read this vault's hardware key data")).toBeVisible();
  await expect(page.getByText('This vault has no master password')).toBeVisible();
  await expect(page.getByPlaceholder('Master password')).toHaveCount(0);

  await page.getByRole('button', { name: 'Choose a different vault' }).click();
  await page.getByRole('button', { name: /^With Password/ }).click();
  await expect(page.getByText('then add the key again in Settings')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Use Hardware Key Instead' })).toHaveCount(0);
  await page.getByPlaceholder('Master password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await expect(page.getByText('No connections yet')).toBeVisible({ timeout: 30_000 });
  await page.getByTitle('Settings').click();
  await expect(page.getByRole('button', { name: 'Add Key Again…' })).toBeVisible();
  expect(records()).toEqual(before);
  expect(savedKey()).toBe(damaged);
  expect(keptKeys()).toEqual([[damaged, 2]]); // #9142
  expect(Date.now() - startedAt).toBeLessThan(10_000); // else the rest proves nothing

  const vaultPath = (await page.evaluate(() => window.nexus.vault.current())) as string;
  await page.evaluate((p) => window.nexus.hardwareKey.setup(p), { ...credential, credentialId: 'second', prfOutput: PRF });
  // With its child processes, or those keep files of the profile open for a while.
  execFileSync('taskkill', ['/pid', String(app!.process().pid), '/t', '/f']);
  expect(savedKey()).not.toBe(damaged);
  expect(keptKeys()).toEqual([[damaged, 1]]); // the other record was made again

  page = await launch();
  await expect(page.getByRole('heading', { name: 'Select a Vault' })).toBeVisible({ timeout: 30_000 });
  const info = await page.evaluate((p) => window.nexus.hardwareKey.getInfo(p), vaultPath);
  expect(info.credentialId).toBe('second');
  await page.evaluate((p) => window.nexus.hardwareKey.unlock(p), { vaultPath, prfOutput: PRF });
  expect(await page.evaluate(() => window.nexus.vault.current())).toBe(vaultPath);
  // The other vault's data is as it was.
  const keyOnly = Object.keys(before).find((f) => f.startsWith('Key Only'))!;
  expect(records()[keyOnly]).toBe(before[keyOnly]);
  expect(keptKeys()).toEqual([[damaged, 1]]);

  // The old key goes with the last vault that needs it.
  const other = path.join(path.dirname(vaultPath), 'Key Only.db');
  await page.evaluate((p) => window.nexus.vault.delete(p), other);
  expect(Object.keys(records())).toHaveLength(1);
  expect(existsSync(copies)).toBe(false);
});
