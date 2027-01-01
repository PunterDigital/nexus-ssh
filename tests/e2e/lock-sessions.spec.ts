import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import { mkdtempSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startTestServer, type TestServer } from '../fixtures/ssh-server';
import { removeDirs } from '../fixtures/temp-dirs';

// What a lock does to the open sessions, the window and a running sync (#7432, #7436, #7438, #7447).
const userDataDir = mkdtempSync(path.join(tmpdir(), 'nexus-e2e-lock-sessions-'));
const remoteDir = mkdtempSync(path.join(tmpdir(), 'nexus-e2e-lock-sessions-remote-'));
const PASSWORD = 'e2e-Correct-Horse-42!';
const OTHER_PASSWORD = 'e2e-Other-Battery-43!';
const HOST = 'Lock Test Server';
const executablePath = process.env.NEXUS_E2E_EXECUTABLE;

let server: TestServer;
let silent: net.Server;
const silentSockets = new Set<net.Socket>();
let app: ElectronApplication;
let page: Page;

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  server = await startTestServer({ root: remoteDir });
  // Takes the connection and never answers: a sync location that hangs.
  silent = net.createServer((socket) => {
    silentSockets.add(socket);
    socket.on('error', () => {});
    socket.resume();
  });
  await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));

  app = await electron.launch({
    ...(executablePath ? { executablePath, args: [] } : { args: [path.resolve(__dirname, '../..')] }),
    env: { ...process.env, NEXUS_USE_BUILT_RENDERER: '1', NEXUS_USER_DATA_DIR: userDataDir, NEXUS_DISABLE_IDLE_LOCK: '1' },
  });
  page = await app.firstWindow();
  await page.getByRole('button', { name: 'Create Your First Vault' }).click();
  await createVault('Work Vault', PASSWORD);

  await page.getByRole('button', { name: 'New Host' }).click();
  await page.getByPlaceholder('My Server').fill(HOST);
  await page.getByPlaceholder('192.168.1.1 or example.com').fill(server.host);
  await page.getByPlaceholder('22').fill(String(server.port));
  await page.getByPlaceholder('root').fill(server.username);
  await page.getByPlaceholder('Enter password').fill(server.password);
  await page.getByRole('button', { name: 'Create Host' }).click();
  await expect(page.getByText(HOST).first()).toBeVisible();
});

test.afterAll(async () => {
  await app?.close().catch(() => {});
  await server?.close();
  for (const socket of silentSockets) socket.destroy();
  silent?.close();
  removeDirs(userDataDir, remoteDir);
});

const tabs = () => page.getByRole('tablist', { name: 'Open sessions' }).getByRole('tab');
const master = () => page.getByPlaceholder('Master password');
const openVault = () => page.evaluate(() => window.nexus.vault.current());
const osLock = () => app.evaluate(({ powerMonitor }) => void powerMonitor.emit('lock-screen'));

async function createVault(name: string, password: string): Promise<void> {
  await page.getByPlaceholder('My Vault').fill(name);
  await page.getByPlaceholder('Choose a strong password').fill(password);
  await page.getByPlaceholder('Repeat your password').fill(password);
  await page.getByRole('button', { name: 'Create Vault', exact: true }).click();
  await expect(page.getByText('No connections yet')).toBeVisible({ timeout: 30_000 });
}

async function connect(): Promise<void> {
  await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Hosts' }).click();
  await page.getByRole('main').getByRole('button', { name: new RegExp(HOST) }).first().click();
  await page
    .getByRole('button', { name: 'Accept Once' })
    .click({ timeout: 5_000 })
    .catch(() => {});
  await expect.poll(() => server.openConnections(), { timeout: 30_000 }).toBe(1);
  await expect(tabs()).toHaveCount(1);
  // The tab and the connection are there before the login is done, and a lock closes a connection
  // that is still opening (#8331). The terminal comes once it is open (#9210).
  await expect(page.locator('[data-terminal-view="shown"] .xterm')).toBeVisible({ timeout: 30_000 });
}

async function lock(): Promise<void> {
  await page.getByRole('button', { name: 'Lock vault' }).click();
  await expect(master()).toBeVisible();
  await expect.poll(openVault).toBeNull();
}

async function unlock(): Promise<void> {
  await master().fill(PASSWORD);
  await master().press('Enter');
  await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible({ timeout: 30_000 });
}

test('the Lock button keeps a session running, out of reach until the vault is unlocked', async () => {
  await connect();
  const sessionId = await page.evaluate(
    async () => ((await window.nexus.ssh.listSessions()) as { id: string }[])[0].id,
  );
  await lock();
  expect(server.openConnections()).toBe(1);

  const attempts = await page.evaluate(async (id) => {
    const tries = [
      window.nexus.ssh.listSessions(),
      window.nexus.ssh.markReady(id),
      window.nexus.ssh.write(id, 'echo locked\n'),
      window.nexus.sftp.list(id, '/'),
    ];
    return Promise.all(tries.map((t) => Promise.resolve(t).then(() => 'worked', (e: Error) => e.message)));
  }, sessionId);
  for (const attempt of attempts) expect(attempt).toMatch(/vault is locked/i);
  expect(server.commands).not.toContain('echo locked');

  await unlock();
  await expect(tabs()).toHaveCount(1);
  expect(
    await page.evaluate((id) => window.nexus.ssh.markReady(id) as Promise<string>, sessionId),
  ).toContain('nexus-test-shell$');
  expect(server.openConnections()).toBe(1);
});

test('an OS screen lock after the Lock button closes the session', async () => {
  await lock();
  expect(server.openConnections()).toBe(1);
  await osLock();
  await expect.poll(() => server.openConnections()).toBe(0);
  await unlock();
  await expect(tabs()).toHaveCount(0);
});

test('an OS screen lock while the vault is being unlocked keeps it locked', async () => {
  await lock();
  // Deriving the key takes a good while, so the lock lands in the middle of it.
  const unlocking = page.evaluate(
    (password) => window.nexus.vault.unlock(password).then(() => 'opened', (e: Error) => e.message),
    PASSWORD,
  );
  await page.waitForTimeout(100);
  await osLock();
  expect(await unlocking).toMatch(/locked before it finished opening/);
  expect(await openVault()).toBeNull();
  await unlock();
});

test('reloading the page or closing the window locks the vault and its sessions', async () => {
  await connect();
  await page.reload();
  await expect(master()).toBeVisible({ timeout: 30_000 });
  expect(await openVault()).toBeNull();
  await expect.poll(() => server.openConnections()).toBe(0);
  await unlock();

  // As on macOS: the app keeps running without a window, and activating it opens a new one.
  await connect();
  await app.evaluate(({ app: electronApp, BrowserWindow }) => {
    electronApp.removeAllListeners('window-all-closed');
    electronApp.on('window-all-closed', () => {});
    BrowserWindow.getAllWindows()[0].close();
  });
  await expect.poll(() => server.openConnections()).toBe(0);
  const reopened = app.waitForEvent('window');
  await app.evaluate(({ app: electronApp }) => void electronApp.emit('activate'));
  page = await reopened;
  await expect(master()).toBeVisible({ timeout: 30_000 });
  expect(await openVault()).toBeNull();

  // The new window gets the lock event too.
  await unlock();
  await connect();
  await osLock();
  await expect(master()).toBeVisible();
  await expect(page.getByText(HOST)).toHaveCount(0);
  await expect.poll(() => server.openConnections()).toBe(0);
  await unlock();
});

const syncTo = (port: number) =>
  page.evaluate(
    (p) =>
      window.nexus.sync.configure({
        backendType: 's3',
        backendConfig: {
          type: 's3',
          bucket: 'vaults',
          endpoint: `http://127.0.0.1:${p}`,
          accessKeyId: 'e2e',
          secretAccessKey: 'e2e',
        },
        syncOnLock: true,
      }),
    port,
  );

test('Lock works at once while the sync location hangs', async () => {
  await syncTo((silent.address() as net.AddressInfo).port);
  const started = Date.now();
  await lock();
  expect(Date.now() - started).toBeLessThan(5_000);
  await expect.poll(() => silentSockets.size, { timeout: 10_000 }).toBeGreaterThan(0);
  // Hanging up ends this upload, so the next test starts clean.
  silent.on('connection', (socket) => socket.destroy());
  for (const socket of silentSockets) socket.destroy();
  await expect(page.getByRole('alert')).toContainText('The last sync before locking failed', { timeout: 30_000 });
});

test('a failed sync is on the lock screen, and explained once the vault is open', async () => {
  await expect(page.getByRole('alert')).toContainText('Unlock the vault to see why');
  await unlock();
  const notice = page.getByRole('alert').filter({ hasText: 'the synced copy may be out of date' });
  // The synced copy is looked at before anything replaces it (#7510), so that step fails first.
  await expect(notice).toContainText('S3 metadata retrieval failed');
  await notice.getByRole('button', { name: 'Dismiss notification' }).click();
  await expect(notice).toHaveCount(0);
});

test('creating another vault from the lock screen closes the sessions of the first', async () => {
  await connect();
  await lock();
  expect(server.openConnections()).toBe(1);
  await page.getByRole('button', { name: 'Create New Vault' }).click();
  await createVault('Other Vault', OTHER_PASSWORD);
  await expect.poll(() => server.openConnections()).toBe(0);
  await expect(tabs()).toHaveCount(0);
});
