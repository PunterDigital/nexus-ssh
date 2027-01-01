import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startTestServer, type TestServer } from '../fixtures/ssh-server';

// A host's login in the form: the saved password stays out of the window until Show (#7488), Test
// Connection uses what the host would use (#7505), and the switch for old servers (#7500).
// Throwaway local SSH servers and an isolated profile, never a real host.
const userDataDir = mkdtempSync(path.join(tmpdir(), 'nexus-e2e-login-'));
const remoteDir = mkdtempSync(path.join(tmpdir(), 'nexus-e2e-login-remote-'));
const PASSWORD = 'e2e-Host-Login-71!';
const executablePath = process.env.NEXUS_E2E_EXECUTABLE;

test.describe.configure({ mode: 'serial' });

let server: TestServer;
let oldServer: TestServer;
let app: ElectronApplication | undefined;
let page: Page;

test.beforeAll(async () => {
  server = await startTestServer({ root: remoteDir, password: 'the-saved-one' });
  oldServer = await startTestServer({ root: remoteDir, oldAlgorithms: { serverHostKey: ['ssh-rsa'] } });
  app = await electron.launch({
    ...(executablePath ? { executablePath, args: [] } : { args: [path.resolve(__dirname, '../..')] }),
    env: {
      ...process.env,
      NEXUS_USE_BUILT_RENDERER: '1',
      NEXUS_USER_DATA_DIR: userDataDir,
      NEXUS_DISABLE_IDLE_LOCK: '1',
    },
  });
  page = await app.firstWindow();
  await page.getByRole('button', { name: 'Create Your First Vault' }).click();
  await page.getByPlaceholder('My Vault').fill('E2E Login Vault');
  await page.getByPlaceholder('Choose a strong password').fill(PASSWORD);
  await page.getByPlaceholder('Repeat your password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Create Vault', exact: true }).click();
  await expect(page.getByText('No connections yet')).toBeVisible({ timeout: 30_000 });
});

test.afterAll(async () => {
  await app?.close().catch(() => {});
  await server?.close();
  await oldServer?.close();
  for (const dir of [userDataDir, remoteDir]) rmSync(dir, { recursive: true, force: true });
});

const main = () => page.locator('main');

async function fillHost(label: string, to: TestServer) {
  await page.getByRole('button', { name: 'New Host' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'New Host' });
  await dialog.getByPlaceholder('My Server').fill(label);
  await dialog.getByPlaceholder('192.168.1.1 or example.com').fill(to.host);
  await dialog.getByPlaceholder('22').fill(String(to.port));
  await dialog.getByPlaceholder('root').fill(to.username);
  await dialog.getByPlaceholder('Enter password').fill(to.password);
  return dialog;
}

async function editHost(label: string) {
  await main().getByRole('button', { name: `More actions for ${label}` }).click();
  await page.getByRole('menuitem', { name: /^Edit/ }).click();
  const dialog = page.getByRole('dialog', { name: `Edit ${label}` });
  await expect(dialog).toBeVisible();
  return dialog;
}

test('a saved password is kept without the window having it, and shown on request', async () => {
  const create = await fillHost('Login A', server);
  await create.getByRole('button', { name: 'Create Host' }).click();
  await expect(create).toHaveCount(0);

  // Nothing the window can list has the password.
  const listed = await page.evaluate(async () => {
    const { nexus } = window as unknown as {
      nexus: { vaults: { list(): Promise<{ id: string }[]> }; hosts: { list(id: string): Promise<unknown> } };
    };
    return JSON.stringify(await nexus.hosts.list((await nexus.vaults.list())[0].id));
  });
  expect(listed).toContain('"has_password":true');
  expect(listed).not.toContain(server.password);

  // Test Connection uses the saved one, and renaming the host keeps it.
  const edit = await editHost('Login A');
  const field = edit.getByLabel('Password', { exact: true });
  await expect(field).toHaveValue('');
  await expect(edit.getByText('A password is saved.')).toBeVisible();
  await edit.getByRole('button', { name: 'Test Connection' }).click();
  await page.getByRole('button', { name: 'Always Accept' }).click({ timeout: 15_000 });
  await expect(edit.getByText('Connection successful')).toBeVisible({ timeout: 15_000 });
  await edit.getByPlaceholder('My Server').fill('Login B');
  await edit.getByRole('button', { name: 'Save Changes' }).click();
  await expect(edit).toHaveCount(0);

  const again = await editHost('Login B');
  await again.getByRole('button', { name: 'Show password' }).click();
  await expect(again.getByLabel('Password', { exact: true })).toHaveValue(server.password);
  await again.getByRole('button', { name: 'Save Changes' }).click();
  await expect(again).toHaveCount(0);

  await main().getByRole('button', { name: /Login B/ }).first().click();
  await expect(page.getByText('Login B (connected)')).toBeVisible({ timeout: 30_000 });
});

test('typing and emptying the field keeps the password; showing and clearing it removes it', async () => {
  await page.getByRole('button', { name: 'Hosts', exact: true }).first().click();
  const typed = await editHost('Login B');
  await typed.getByLabel('Password', { exact: true }).fill('x');
  await typed.getByLabel('Password', { exact: true }).fill('');
  await typed.getByRole('button', { name: 'Save Changes' }).click();
  await expect(typed).toHaveCount(0);

  const shown = await editHost('Login B');
  await shown.getByRole('button', { name: 'Show password' }).click();
  await expect(shown.getByLabel('Password', { exact: true })).toHaveValue(server.password);
  await shown.getByLabel('Password', { exact: true }).fill('');
  await expect(shown.getByText('The saved password is removed when you save.')).toBeVisible();
  await shown.getByRole('button', { name: 'Save Changes' }).click();
  await expect(shown).toHaveCount(0);

  // The method stays, without a password.
  const after = await editHost('Login B');
  await expect(after.getByLabel('Method')).toHaveValue('password');
  await expect(after.getByText('Stored encrypted in this vault.')).toBeVisible();
  await after.getByRole('button', { name: 'Cancel' }).click();
});

test('an old server needs its own switch, which the error names', async () => {
  const dialog = await fillHost('Old box', oldServer);
  await dialog.getByRole('button', { name: 'Test Connection' }).click();
  await expect(dialog.getByRole('alert')).toContainText('"Allow old security methods" under Advanced', {
    timeout: 15_000,
  });

  await dialog.getByRole('button', { name: 'Advanced' }).click();
  await dialog.getByRole('checkbox', { name: /^Allow old security methods/ }).check();
  await dialog.getByRole('button', { name: 'Test Connection' }).click();
  await page.getByRole('button', { name: 'Always Accept' }).click({ timeout: 15_000 });
  await expect(dialog.getByText('Connection successful')).toBeVisible({ timeout: 15_000 });
  await dialog.getByRole('button', { name: 'Create Host' }).click();
  await expect(dialog).toHaveCount(0);

  await main().getByRole('button', { name: /Old box/ }).first().click();
  await expect(page.getByText('Old box (connected)')).toBeVisible({ timeout: 30_000 });
});
