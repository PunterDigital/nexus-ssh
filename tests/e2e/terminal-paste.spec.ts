import {
  test,
  expect,
  _electron as electron,
  type ElectronApplication,
  type Page,
} from '@playwright/test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startTestServer, type TestServer } from '../fixtures/ssh-server';

// #7452: pasted text loses its control characters, and text with line breaks is shown first when
// the shell doesn't use bracketed paste. Throwaway local server, isolated profile. The paste
// events are built in the page, so the shared OS clipboard stays out of it.
const userDataDir = mkdtempSync(path.join(tmpdir(), 'nexus-e2e-paste-'));
const remoteDir = mkdtempSync(path.join(tmpdir(), 'nexus-e2e-paste-remote-'));
const PASSWORD = 'e2e-Correct-Horse-42!';
const executablePath = process.env.NEXUS_E2E_EXECUTABLE;

let server: TestServer;
let app: ElectronApplication | undefined;

test.beforeAll(async () => {
  server = await startTestServer({ root: remoteDir });
});

test.afterAll(async () => {
  await app?.close().catch(() => {});
  await server?.close();
  for (const dir of [userDataDir, remoteDir]) rmSync(dir, { recursive: true, force: true });
});

const paste = (page: Page, text: string) =>
  page.locator('.xterm-helper-textarea').evaluate((el, value) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', value);
    el.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true })
    );
  }, text);

test('pasted text is cleaned, and lines a shell would run at once are shown first', async () => {
  app = await electron.launch({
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
  // No WebGL2: xterm's DOM renderer has rows the test can read (see ssh-session.spec.ts).
  await app.context().addInitScript(() => {
    const getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (
      this: HTMLCanvasElement,
      type: string,
      ...rest: unknown[]
    ) {
      return type === 'webgl2' ? null : Reflect.apply(getContext, this, [type, ...rest]);
    } as typeof getContext;
  });
  const page = await app.firstWindow();
  await page.reload();

  await page.getByRole('button', { name: 'Create Your First Vault' }).click();
  await page.getByPlaceholder('My Vault').fill('E2E Paste');
  await page.getByPlaceholder('Choose a strong password').fill(PASSWORD);
  await page.getByPlaceholder('Repeat your password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Create Vault', exact: true }).click();
  await expect(page.getByText('No connections yet')).toBeVisible({ timeout: 30_000 });

  await page.getByRole('button', { name: 'New Host' }).click();
  await page.getByPlaceholder('My Server').fill('E2E Paste Server');
  await page.getByPlaceholder('192.168.1.1 or example.com').fill(server.host);
  await page.getByPlaceholder('22').fill(String(server.port));
  await page.getByPlaceholder('root').fill(server.username);
  await page.getByPlaceholder('Enter password').fill(server.password);
  await page.getByRole('button', { name: 'Create Host' }).click();
  await page
    .getByRole('button', { name: /E2E Paste Server/ })
    .first()
    .click();
  await page
    .getByRole('button', { name: 'Accept Once' })
    .click({ timeout: 5_000 })
    .catch(() => {});
  const rows = page.locator('.xterm-rows');
  await expect(rows).toContainText('nexus-test-shell$', { timeout: 30_000 });
  await page.locator('.xterm').first().click();
  const dialog = page.getByRole('dialog', { name: 'Paste 2 lines?' });

  // 1. One line goes straight in, once, and nothing runs until Enter.
  await paste(page, 'echo single');
  await expect(rows).toContainText('$ echo single');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(server.commands).toEqual([]);
  await page.keyboard.press('Enter');
  await expect.poll(() => server.commands).toEqual(['echo single']);

  // 2. Two lines in a shell without bracketed paste: Cancel sends nothing, Paste sends them.
  await paste(page, 'echo one\necho two\n');
  await expect(dialog.getByLabel('Text to paste')).toContainText('echo two');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toBeHidden();
  expect(server.commands).toEqual(['echo single']);
  await paste(page, 'echo one\necho two\n');
  await dialog.getByRole('button', { name: 'Paste', exact: true }).click();
  await expect.poll(() => server.commands).toEqual(['echo single', 'echo one', 'echo two']);

  // 3. With bracketed paste on there is no question, and the text can't end the paste early.
  // The test shell echoes what it gets, so typing the sequence turns the mode on.
  await page.locator('.xterm').first().click();
  await page.keyboard.press('Escape');
  await page.keyboard.type('[?2004h');
  await page.keyboard.press('Enter');
  await expect.poll(() => server.commands.length).toBe(4);
  await paste(page, 'echo three\u001b[201~\necho four');
  await page.keyboard.press('Enter');
  await expect.poll(() => server.commands.length).toBe(6);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(server.commands.slice(4)).toEqual([
    '\u001b[200~echo three[201~',
    'echo four\u001b[201~',
  ]);
});
