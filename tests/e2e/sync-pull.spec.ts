import {
  test,
  expect,
  _electron as electron,
  type ElectronApplication,
  type Page,
} from '@playwright/test';
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { removeDirs } from '../fixtures/temp-dirs';

// #5611: a pull checks the synced vault before it replaces the local one. Garbage and an
// older copy put in the sync location are refused and the local vault stays as it was; a
// genuine copy is swapped in and the old files are kept as .bak. Real SQLCipher vaults, a
// temp folder as the backend, an isolated profile.
const userDataDir = mkdtempSync(path.join(tmpdir(), 'nexus-e2e-pull-'));
const syncDir = mkdtempSync(path.join(tmpdir(), 'nexus-e2e-pull-remote-'));
const asideDir = mkdtempSync(path.join(tmpdir(), 'nexus-e2e-pull-aside-'));
const PASSWORD = 'e2e-Pull-Check-57!';
const executablePath = process.env.NEXUS_E2E_EXECUTABLE;

let app: ElectronApplication | undefined;

// The FTPS form check reuses the first test's (unlocked) app.
test.describe.configure({ mode: 'serial' });

test.afterAll(async () => {
  await app?.close().catch(() => {});
  removeDirs(userDataDir, syncDir, asideDir);
});

const launch = () =>
  electron.launch({
    ...(executablePath
      ? { executablePath, args: [] }
      : { args: [path.resolve(__dirname, '../..')] }),
    env: {
      ...process.env,
      NEXUS_USE_BUILT_RENDERER: '1',
      NEXUS_USER_DATA_DIR: userDataDir,
      NEXUS_DISABLE_IDLE_LOCK: '1',
    },
  });

const remoteFile = (ext: '.db' | '.db.salt') => {
  const name = readdirSync(syncDir).find((f) => f.endsWith('.db'));
  if (!name) throw new Error('no vault in the sync folder');
  return path.join(syncDir, ext === '.db' ? name : name + '.salt');
};

async function openVaultSync(p: Page): Promise<void> {
  await p
    .locator('header')
    .getByRole('button', { name: 'Settings', exact: true })
    .click();
  const section = p
    .getByRole('tab', { name: 'Vault Sync', exact: true })
    .or(p.getByRole('button', { name: 'Vault Sync', exact: true }));
  await section.first().click();
  await expect(p.getByRole('combobox', { name: 'Backend' })).toBeVisible();
}

async function openHosts(p: Page): Promise<void> {
  await p
    .getByRole('navigation', { name: 'Main' })
    .getByRole('button', { name: 'Hosts', exact: true })
    .click();
}

async function addHost(p: Page, label: string): Promise<void> {
  await openHosts(p);
  await p.getByRole('button', { name: 'New Host' }).click();
  await p.getByPlaceholder('My Server').fill(label);
  await p.getByPlaceholder('192.168.1.1 or example.com').fill('192.0.2.10');
  await p.getByPlaceholder('root').fill('tester');
  await p.getByRole('button', { name: 'Create Host' }).click();
  await expect(hostCard(p, label)).toBeVisible();
}

const hostCard = (p: Page, label: string) =>
  p.getByRole('button', { name: new RegExp(label) }).first();

/** The toast a manual push or pull leaves (status on success, alert on failure). */
const syncToasts = (p: Page) =>
  p
    .getByRole('status')
    .or(p.getByRole('alert'))
    .filter({ hasText: /Sync (push|pull) (completed|failed)/ });

async function sync(p: Page, direction: 'Push' | 'Pull'): Promise<void> {
  await openVaultSync(p);
  // The previous sync's toast stays for 5 s: let it go, so the next check sees this sync's.
  await expect(syncToasts(p)).toHaveCount(0, { timeout: 10_000 });
  await p.getByRole('button', { name: direction, exact: true }).click();
}

const pushed = (p: Page) =>
  expect(p.getByRole('status').filter({ hasText: 'Sync push completed' })).toBeVisible({
    timeout: 15_000,
  });

test('a pull refuses garbage and an older copy, and swaps in a genuine one with a backup', async () => {
  app = await launch();
  let page = await app.firstWindow();

  await page.getByRole('button', { name: 'Create Your First Vault' }).click();
  await page.getByPlaceholder('My Vault').fill('E2E Pull Check');
  await page.getByPlaceholder('Choose a strong password').fill(PASSWORD);
  await page.getByPlaceholder('Repeat your password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Create Vault', exact: true }).click();
  await expect(page.getByText('No connections yet')).toBeVisible({ timeout: 30_000 });

  // Folder backend, no automatic syncs (lock / launch) so only the test's pushes and pulls run.
  await openVaultSync(page);
  await page.getByRole('combobox', { name: 'Backend' }).selectOption('filesystem');
  await page.getByRole('textbox', { name: 'Directory path' }).fill(syncDir);
  await page.getByRole('button', { name: 'Save connection' }).click();
  await expect(page.getByRole('button', { name: 'Push', exact: true })).toBeEnabled();
  for (const name of ['Sync on vault lock', 'Sync on app launch']) {
    const sw = page.getByRole('switch', { name });
    if ((await sw.getAttribute('aria-checked')) === 'true') await sw.click();
    await expect(sw).toHaveAttribute('aria-checked', 'false');
  }

  await addHost(page, 'First Host');
  await sync(page, 'Push');
  await pushed(page);
  // Keep generation 1 aside: the "older copy" for later.
  copyFileSync(remoteFile('.db'), path.join(asideDir, 'gen1.db'));
  copyFileSync(remoteFile('.db.salt'), path.join(asideDir, 'gen1.db.salt'));

  await addHost(page, 'Second Host');
  await sync(page, 'Push');
  await pushed(page);
  copyFileSync(remoteFile('.db'), path.join(asideDir, 'gen2.db'));

  // 1. Garbage in the sync location: refused, the vault keeps both hosts.
  writeFileSync(remoteFile('.db'), 'this is not a vault');
  await sync(page, 'Pull');
  const question = page.getByRole('dialog', { name: 'Which version do you want to keep?' });
  await expect(question).toContainText("doesn't open with this vault's password", { timeout: 30_000 });
  await expect(question.getByRole('button', { name: 'Use the synced copy' })).toBeDisabled();
  await question.getByLabel('New password from the other device', { exact: true }).fill('not a vault at all');
  await question.getByRole('button', { name: 'Use the synced copy' }).click();
  await expect(page.getByRole('alert').filter({ hasText: "doesn't open with that password" })).toBeVisible({
    timeout: 30_000,
  });
  await openHosts(page);
  await expect(hostCard(page, 'First Host')).toBeVisible();
  await expect(hostCard(page, 'Second Host')).toBeVisible();

  // 2. The older genuine copy put back: refused as older.
  copyFileSync(path.join(asideDir, 'gen1.db'), remoteFile('.db'));
  await sync(page, 'Pull');
  await expect(page.getByRole('alert').filter({ hasText: 'older copy' })).toBeVisible({
    timeout: 30_000,
  });
  await openHosts(page);
  await expect(hostCard(page, 'Second Host')).toBeVisible();

  // 3. The last synced copy, after a restart, with a change here that was never pushed: asked
  //    first (#7510). Cancel keeps the change; then it is swapped in, with a backup.
  copyFileSync(path.join(asideDir, 'gen2.db'), remoteFile('.db'));
  await addHost(page, 'Unsynced Host'); // local change the pull will replace
  await app.close();
  app = await launch();
  page = await app.firstWindow();
  await page.getByPlaceholder('Master password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await expect(hostCard(page, 'Unsynced Host')).toBeVisible({ timeout: 30_000 });

  await sync(page, 'Pull');
  const changed = page.getByRole('dialog', { name: 'Which version do you want to keep?' });
  await expect(changed).toContainText('changes that were never pushed', { timeout: 30_000 });
  await changed.getByRole('button', { name: 'Cancel' }).click();
  await openHosts(page);
  await expect(hostCard(page, 'Unsynced Host')).toBeVisible();

  await sync(page, 'Pull');
  await changed.getByRole('button', { name: 'Use the synced copy' }).click();
  await expect(
    page.getByRole('status').filter({ hasText: 'Sync pull completed' })
  ).toBeVisible({ timeout: 30_000 });
  // The history is still there after the restart, and the folder is still this device's (#7444).
  const events = page.getByRole('list', { name: 'Sync history' }).getByRole('listitem');
  await expect(events.nth(0)).toContainText('Pulled vault from remote');
  await expect(events.nth(1)).toContainText('Conflict');
  expect(await events.count()).toBeGreaterThanOrEqual(6);
  await expect(page.getByRole('textbox', { name: 'Directory path' })).toHaveValue(syncDir);
  await openHosts(page);
  await expect(hostCard(page, 'Second Host')).toBeVisible();
  await expect(page.getByRole('button', { name: /Unsynced Host/ })).toHaveCount(0);
  const vaultDir = path.join(userDataDir, 'vaults');
  const files = readdirSync(vaultDir);
  expect(files.some((f) => f.endsWith('.db.bak'))).toBe(true);
  expect(files.some((f) => f.endsWith('.db.salt.bak'))).toBe(true);
  expect(files.filter((f) => f.startsWith('.sync_tmp_'))).toEqual([]);

  // The pulled vault still opens after a restart.
  await app.close();
  app = await launch();
  page = await app.firstWindow();
  await page.getByPlaceholder('Master password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await expect(hostCard(page, 'Second Host')).toBeVisible({ timeout: 30_000 });
  expect(existsSync(vaultDir)).toBe(true);
});

test('two devices: a push asks before it replaces the other one, and an unlock brings changes in', async () => {
  const vaultFile = (await (await app!.firstWindow()).evaluate(() =>
    window.nexus.vault.current()
  )) as string;
  const open = async (host: string): Promise<Page> => {
    app = await launch();
    const p = await app.firstWindow();
    await p.getByPlaceholder('Master password').fill(PASSWORD);
    await p.getByRole('button', { name: 'Unlock', exact: true }).click();
    await expect(hostCard(p, host)).toBeVisible({ timeout: 30_000 });
    return p;
  };
  /** Another device adds a host and pushes it; this device's vault file stays as it was. */
  const otherDevicePushes = async (host: string) => {
    await app!.close();
    const aside = path.join(asideDir, 'this-device.db');
    copyFileSync(vaultFile, aside);
    const p = await open('Second Host');
    await addHost(p, host);
    await sync(p, 'Push');
    await pushed(p);
    await app!.close();
    copyFileSync(aside, vaultFile);
  };

  await otherDevicePushes('Added Elsewhere');
  let page = await open('Second Host');
  await addHost(page, 'Only Here');
  await sync(page, 'Push');
  const question = page.getByRole('dialog', { name: 'Which version do you want to keep?' });
  await expect(question).toContainText('Another device changed the synced copy', { timeout: 30_000 });
  await question.getByRole('button', { name: 'Keep this vault' }).click();
  await pushed(page);
  await openHosts(page);
  await expect(hostCard(page, 'Only Here')).toBeVisible();
  await expect(page.getByRole('button', { name: /Added Elsewhere/ })).toHaveCount(0);

  // With sync at launch on, unlocking is enough to get what another device pushed (#7444).
  await openVaultSync(page);
  await page.getByRole('switch', { name: 'Sync on app launch' }).click();
  await expect(page.getByText('Saved', { exact: true })).toBeVisible();
  await otherDevicePushes('Added Later');
  page = await open('Only Here');
  await expect(hostCard(page, 'Added Later')).toBeVisible({ timeout: 30_000 });
});

test('a new FTP backend starts on FTPS; plain FTP shows a warning', async () => {
  const page = await app!.firstWindow();
  await openVaultSync(page);
  await page.getByRole('combobox', { name: 'Backend' }).selectOption('ftp');
  const ftps = page.getByRole('switch', { name: 'Use FTPS (TLS)' });
  const warning = page
    .getByRole('note')
    .filter({ hasText: 'Plain FTP sends your FTP password' });
  await expect(ftps).toHaveAttribute('aria-checked', 'true');
  await expect(warning).toHaveCount(0);
  await ftps.click();
  await expect(ftps).toHaveAttribute('aria-checked', 'false');
  await expect(warning).toBeVisible();
});

test('an FTP connection saved without a choice pauses sync and says so until one is made', async () => {
  const page = await app!.firstWindow();
  await openHosts(page);
  // As an older version saved it: no ftpTls. Nothing listens on port 1.
  await page.evaluate(() =>
    window.nexus.sync.configure({
      backendType: 'ftp',
      backendConfig: { type: 'ftp', host: '127.0.0.1', port: 1, username: 'u', password: 'p-7492' },
      syncInterval: 0,
      syncOnLock: false,
      syncOnLaunch: false,
    })
  );
  // The bar is read again on a view change.
  const main = page.getByRole('navigation', { name: 'Main' });
  await main.getByRole('button', { name: 'Keychain', exact: true }).click();
  const notice = page.getByRole('region', { name: 'Vault sync is paused' });
  await expect(notice).toContainText('Turn on FTPS, or confirm plain FTP');
  await notice.getByRole('button', { name: 'Open sync settings' }).click();
  await expect(page.getByRole('combobox', { name: 'Backend' })).toHaveValue('ftp');

  const push = page.getByRole('button', { name: 'Push', exact: true });
  await push.click();
  await expect(page.getByRole('alert').filter({ hasText: 'Sync is paused' })).toBeVisible();

  // Plain FTP needs a second yes.
  await page.getByRole('button', { name: 'Use plain FTP' }).click();
  await page.getByRole('button', { name: 'Save connection' }).click();
  const confirm = page.getByRole('dialog', { name: 'Use this connection?' });
  await expect(confirm).toContainText('Encryption will be off');
  await confirm.getByRole('button', { name: 'Use this connection' }).click();
  await expect(push).toBeEnabled();
  await main.getByRole('button', { name: 'Keychain', exact: true }).click();
  await expect(page.getByRole('combobox', { name: 'Backend' })).toHaveCount(0);
  await expect(notice).toHaveCount(0);
});
