import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import { mkdtempSync } from 'node:fs';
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
const executablePath = process.env.NEXUS_E2E_EXECUTABLE;
const IS_MAC = process.platform === 'darwin';
let app: ElectronApplication | undefined;

test.afterAll(async () => {
  await app?.close().catch(() => {});
  removeDirs(userDataDir);
});

async function addVirtualSecurityKey(page: Page) {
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
      hasPrf: true,
      automaticPresenceSimulation: true,
    },
  });
  return { cdp, authenticatorId };
}

test('hardware key: a passwordless vault is created and unlocked through real WebAuthn PRF', async () => {
  test.setTimeout(180_000);
  app = await electron.launch({
    ...(executablePath ? { executablePath, args: [] } : { args: [path.resolve(__dirname, '../..')] }),
    env: { ...process.env, NEXUS_USE_BUILT_RENDERER: '1', NEXUS_USER_DATA_DIR: userDataDir, NEXUS_DISABLE_IDLE_LOCK: '1' },
  });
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
