import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { removeDirs } from '../fixtures/temp-dirs';

// #5661: Argon2id moved to a worker thread and the change-password reopen reuses the new
// key. #7449: Settings → Security changes it. The vault must reopen with the new password after a
// restart and refuse the old one, and its old backups must be gone. This is the only test of the
// change on real SQLCipher: tests/unit/change-password.test.ts has every failure and stop.
const userDataDir = mkdtempSync(path.join(tmpdir(), 'nexus-e2e-chpw-'));
const OLD = 'e2e-Old-Password-61!';
const NEW = 'e2e-New-Password-61!';
const executablePath = process.env.NEXUS_E2E_EXECUTABLE;

const launch = (): Promise<ElectronApplication> =>
  electron.launch({
    ...(executablePath ? { executablePath, args: [] } : { args: [path.resolve(__dirname, '../..')] }),
    env: {
      ...process.env,
      NEXUS_USE_BUILT_RENDERER: '1',
      NEXUS_USER_DATA_DIR: userDataDir,
      NEXUS_DISABLE_IDLE_LOCK: '1',
    },
  });

test.afterAll(() => removeDirs(userDataDir));

test('change password rekeys the vault: the new password opens it after a restart, the old one does not', async () => {
  const app = await launch();
  const page = await app.firstWindow();
  await page.getByRole('button', { name: 'Create Your First Vault' }).click();
  await page.getByPlaceholder('My Vault').fill('E2E Password Change');
  await page.getByPlaceholder('Choose a strong password').fill(OLD);
  await page.getByPlaceholder('Repeat your password').fill(OLD);
  await page.getByRole('button', { name: 'Create Vault', exact: true }).click();
  await expect(page.getByText('No connections yet')).toBeVisible({ timeout: 30_000 });

  // Backups of this vault, and a file of another one with nearly the same name.
  const vaults = path.join(userDataDir, 'vaults');
  const db = readdirSync(vaults).find((f) => f.endsWith('.db'))!;
  for (const name of [`${db}.bak`, `${db}.salt.bak`, `x${db}.bak`]) writeFileSync(path.join(vaults, name), name);
  const saltBefore = readFileSync(path.join(vaults, `${db}.salt`), 'utf8');

  await page.getByTitle('Settings').click();
  await page.getByRole('button', { name: 'Change Password…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Change Master Password' });
  await expect(dialog).toContainText("This vault's old backups are deleted and can't be brought back");
  await expect(dialog).not.toContainText('Hardware key'); // none set up
  await dialog.getByRole('button', { name: 'Cancel' }).click();

  // With a hardware key, the dialog says that it goes off. (Touching it: change-password.test.ts.)
  const hasKey = () =>
    page.evaluate(async () => window.nexus.hardwareKey.has((await window.nexus.vault.current()) as string));
  await page.evaluate(() => {
    const bytes = btoa('x'.repeat(32));
    return window.nexus.hardwareKey.setup({
      credentialId: bytes, prfSalt: bytes, prfOutput: bytes, rpId: 'localhost', userHandle: bytes,
    });
  });
  expect(await hasKey()).toBe(true);
  await page.getByRole('button', { name: 'Change Password…' }).click();
  await expect(dialog).toContainText('Hardware key unlock is turned off, unless you touch the key');
  const confirm = dialog.getByRole('button', { name: 'Delete Old Backups and Change' });
  await expect(confirm).toBeDisabled();
  const type = async (current: string) => {
    await dialog.getByLabel('Current password', { exact: true }).fill(current);
    await dialog.getByLabel('New password', { exact: true }).fill(NEW);
    await dialog.getByLabel('Confirm new password', { exact: true }).fill(NEW);
  };

  await type('not the password');
  await confirm.click();
  await expect(dialog.getByText('The current password is wrong.')).toBeVisible({ timeout: 30_000 });
  expect(readdirSync(vaults)).toContain(`${db}.bak`);

  await type(OLD);
  await confirm.click();
  await expect(page.getByText('Master password changed', { exact: true }).first()).toBeVisible({ timeout: 60_000 });
  await expect(dialog).toBeHidden();
  expect(readdirSync(vaults).sort()).toEqual([db, `${db}.salt`, `x${db}.bak`].sort());
  expect(readFileSync(path.join(vaults, `${db}.salt`), 'utf8')).not.toBe(saltBefore);
  expect(await hasKey()).toBe(false);
  // Still open (the reopen after the change worked).
  expect(await page.evaluate(() => window.nexus.vault.current())).toBeTruthy();
  await app.close();

  const app2 = await launch();
  const page2 = await app2.firstWindow();
  await page2.getByPlaceholder('Master password').fill(OLD);
  await page2.getByRole('button', { name: 'Unlock', exact: true }).click();
  await expect(page2.getByText(/wrong password/i)).toBeVisible({ timeout: 30_000 });
  await page2.getByPlaceholder('Master password').fill(NEW);
  await page2.getByRole('button', { name: 'Unlock', exact: true }).click();
  await expect(page2.getByText('No connections yet')).toBeVisible({ timeout: 30_000 });

  // The failed unlock is reported once, and the vault's list has the times and kinds (#7484).
  await expect(page2.getByText(/^\d failed unlocks? since your last visit/)).toBeVisible();
  expect(await page2.evaluate(() => window.nexus.securityEvents.failedUnlocks())).toBe(0);
  await page2.getByTitle('Settings').click();
  const events = page2.getByRole('list', { name: 'Security events' });
  const items = events.getByRole('listitem'); // newest first
  await expect(items.nth(0)).toContainText('Unlocked with the master password');
  await expect(items.nth(1)).toContainText('Failed unlock');
  await expect(events).toContainText('Master password changed');
  await app2.close();
});
