import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { removeDirs } from '../fixtures/temp-dirs';

// #6042: the real WebAuthn ceremony (create + PRF, then an assertion on unlock) against a CDP
// virtual FIDO2 security key, through the create screen and the lock screen. On macOS Nexus
// enrols touch-only (Electron there has no PIN entry, so a key that needs its PIN got the
// request cancelled with NotAllowedError): a non-resident credential, mode "discouraged".
// Windows keeps "preferred". A virtual key can't be given a PIN, so the PIN refusal itself
// isn't reproducible here; the unit tests cover the options and the error text.
const userDataDir = mkdtempSync(path.join(tmpdir(), 'nexus-e2e-webauthn-'));
const passwordDir = mkdtempSync(path.join(tmpdir(), 'nexus-e2e-webauthn-pw-'));
const executablePath = process.env.NEXUS_E2E_EXECUTABLE;
const IS_MAC = process.platform === 'darwin';
let app: ElectronApplication | undefined;

test.afterEach(async () => {
  await app?.close().catch(() => {});
  app = undefined;
});
test.afterAll(() => removeDirs(userDataDir, passwordDir));

const launch = (profile: string) =>
  electron.launch({
    ...(executablePath ? { executablePath, args: [] } : { args: [path.resolve(__dirname, '../..')] }),
    env: { ...process.env, NEXUS_USE_BUILT_RENDERER: '1', NEXUS_USER_DATA_DIR: profile, NEXUS_DISABLE_IDLE_LOCK: '1' },
  });

async function addVirtualSecurityKey(page: Page, hasPrf = true) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable', { enableUI: false });
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      ctap2Version: 'ctap2_1',
      transport: 'usb',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      hasPrf,
      automaticPresenceSimulation: true,
    },
  });
  return { cdp, authenticatorId };
}

test('hardware key: a passwordless vault is created and unlocked through real WebAuthn PRF', async () => {
  test.setTimeout(180_000);
  app = await launch(userDataDir);
  const page = await app.firstWindow();
  const errors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  const { cdp, authenticatorId } = await addVirtualSecurityKey(page);

  await page.getByRole('button', { name: 'Create Your First Vault' }).click();
  await page.getByPlaceholder('My Vault').fill('WebAuthn Vault');
  await page.getByText('Passwordless — unlock with hardware key').click();
  if (IS_MAC) {
    await expect(page.getByText("On macOS you'll only be asked to touch the key, not for its PIN.")).toBeVisible();
  } else {
    await expect(page.getByText('not for its PIN')).toHaveCount(0);
  }
  await page.getByRole('button', { name: 'Create with Hardware Key' }).click();
  await expect(page.getByText('No connections yet')).toBeVisible({ timeout: 30_000 });

  // It can't be removed from such a vault.
  await page.getByTitle('Settings').click();
  await expect(page.getByText('The only way to open this vault')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Remove Key…' })).toHaveCount(0);

  const vaultPath = await page.evaluate(() => window.nexus.vault.current());
  expect(vaultPath).toBeTruthy();
  const info = await page.evaluate((p) => window.nexus.hardwareKey.getInfo(p as string), vaultPath);
  expect(info.passwordless).toBe(true);
  expect(info.rpId).toBe('localhost');
  expect(info.userVerification).toBe(IS_MAC ? 'discouraged' : 'preferred');

  const { credentials } = await cdp.send('WebAuthn.getCredentials', { authenticatorId });
  expect(credentials).toHaveLength(1);
  if (IS_MAC) expect(credentials[0].isResidentCredential).toBe(false);

  // Lock the same way an OS screen lock does, then unlock with the key on the lock screen.
  await app.evaluate(({ powerMonitor }) => powerMonitor.emit('lock-screen'));
  await expect(page.getByText('Touch your hardware key to unlock')).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name: 'Unlock with Hardware Key' }).click();
  await expect(page.getByText('No connections yet')).toBeVisible({ timeout: 30_000 });
  expect(await page.evaluate(() => window.nexus.vault.current())).toBe(vaultPath);

  // A key that isn't there any more: the lock screen explains instead of quoting WebAuthn.
  await cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId });
  await app.evaluate(({ powerMonitor }) => powerMonitor.emit('lock-screen'));
  await expect(page.getByText('Touch your hardware key to unlock')).toBeVisible({ timeout: 30_000 });
  const other = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', ctap2Version: 'ctap2_1', transport: 'usb', hasPrf: true, automaticPresenceSimulation: true },
  });
  await page.getByRole('button', { name: 'Unlock with Hardware Key' }).click();
  const message = page.locator('[aria-live="assertive"]').filter({ hasText: 'security key' });
  await expect(message).toBeVisible({ timeout: 90_000 });
  await expect(message).not.toContainText('w3.org');
  if (IS_MAC) await expect(message).toContainText("can't ask a key for its PIN on macOS");
  await cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId: other.authenticatorId });

  expect(errors).toEqual([]);
});

// #9104: a key next to the master password, through Settings.
test('hardware key: added to a vault with a password, kept in a password change, and removed', async () => {
  test.setTimeout(240_000);
  const OLD = 'e2e-Old-Password-91!';
  const NEW = 'e2e-New-Password-91!';
  app = await launch(passwordDir);
  const page = await app.firstWindow();
  await page.getByRole('button', { name: 'Create Your First Vault' }).click();
  await page.getByPlaceholder('My Vault').fill('Both Ways');
  await page.getByPlaceholder('Choose a strong password').fill(OLD);
  await page.getByPlaceholder('Repeat your password').fill(OLD);
  await page.getByRole('button', { name: 'Create Vault', exact: true }).click();
  await expect(page.getByText('No connections yet')).toBeVisible({ timeout: 30_000 });

  const store = path.join(passwordDir, 'hwkey-store');
  const record = () => {
    const name = existsSync(store) ? readdirSync(store).find((f) => f.endsWith('.hwkey')) : undefined;
    return name && readFileSync(path.join(store, name)).toString('hex');
  };
  const lock = () => app!.evaluate(({ powerMonitor }) => powerMonitor.emit('lock-screen'));
  const withKey = page.getByRole('button', { name: 'Use Hardware Key Instead' });
  const password = page.getByPlaceholder('Master password');
  const open = async () => {
    await expect(page.getByText('No connections yet')).toBeVisible({ timeout: 30_000 });
    await page.getByTitle('Settings').click();
  };

  // A key that can't do it: nothing is stored.
  await page.getByTitle('Settings').click();
  const noPrf = await addVirtualSecurityKey(page, false);
  await page.getByRole('button', { name: 'Add Key…' }).click();
  const adding = page.getByRole('dialog', { name: 'Add Hardware Key' });
  await expect(adding).toContainText('Your master password keeps working');
  await adding.getByRole('button', { name: 'Add Key' }).click();
  await expect(adding.locator('[aria-live="assertive"]')).toBeVisible({ timeout: 90_000 });
  expect(record()).toBeUndefined();
  await noPrf.cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId: noPrf.authenticatorId });

  await addVirtualSecurityKey(page);
  await adding.getByRole('button', { name: 'Add Key' }).click();
  await expect(page.getByText('Hardware key added', { exact: true }).first()).toBeVisible({ timeout: 60_000 });
  const first = record();
  expect(first).toBeTruthy();

  // The lock screen offers both, and both open it.
  await lock();
  await expect(password).toBeVisible({ timeout: 30_000 });
  await withKey.click();
  await open();
  await lock();
  await password.fill(OLD);
  await expect(withKey).toBeVisible();
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await open();

  // Change the password: a cancelled touch changes nothing, a touch keeps the key.
  await page.getByRole('button', { name: 'Change Password…' }).click();
  const changing = page.getByRole('dialog', { name: 'Change Master Password' });
  await changing.getByLabel('Current password', { exact: true }).fill(OLD);
  await changing.getByLabel('New password', { exact: true }).fill(NEW);
  await changing.getByLabel('Confirm new password', { exact: true }).fill(NEW);
  await changing.getByLabel('Keep hardware key unlock').check();
  const salt = () => readFileSync(path.join(passwordDir, 'vaults', 'Both Ways.db.salt'), 'utf8');
  const saltBefore = salt();
  await page.evaluate(() => {
    const real = navigator.credentials.get.bind(navigator.credentials);
    navigator.credentials.get = async () => {
      navigator.credentials.get = real;
      throw new DOMException('cancelled', 'NotAllowedError');
    };
  });
  const confirm = changing.getByRole('button', { name: 'Delete Old Backups and Change' });
  await confirm.click();
  await expect(changing.locator('[aria-live="assertive"]')).toBeVisible({ timeout: 30_000 });
  expect(salt()).toBe(saltBefore);
  expect(record()).toBe(first);
  await confirm.click();
  await expect(page.getByText('Master password changed', { exact: true }).first()).toBeVisible({ timeout: 60_000 });
  expect(salt()).not.toBe(saltBefore);
  expect(record()).not.toBe(first);

  await lock();
  await withKey.click({ timeout: 30_000 });
  await open();

  // Remove it: only with the master password.
  await page.getByRole('button', { name: 'Remove Key…' }).click();
  const removing = page.getByRole('dialog', { name: 'Remove Hardware Key' });
  await removing.getByLabel('Master password', { exact: true }).fill(OLD);
  await removing.getByRole('button', { name: 'Remove Key' }).click();
  await expect(removing.getByText('The master password is wrong.')).toBeVisible({ timeout: 30_000 });
  expect(record()).toBeTruthy();
  await removing.getByLabel('Master password', { exact: true }).fill(NEW);
  await removing.getByRole('button', { name: 'Remove Key' }).click();
  await expect(page.getByText('Hardware key removed', { exact: true }).first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('button', { name: 'Add Key…' })).toBeVisible();
  expect(record()).toBeUndefined();

  await lock();
  await password.fill(NEW);
  await expect(withKey).toHaveCount(0);
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await open();
});
