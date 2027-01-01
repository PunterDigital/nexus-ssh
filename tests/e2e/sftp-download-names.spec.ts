import {
  test,
  expect,
  _electron as electron,
  type ElectronApplication,
  type Page,
} from '@playwright/test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startTestServer, type TestServer } from '../fixtures/ssh-server';
import { removeDirs } from '../fixtures/temp-dirs';

// #5610: a hostile SFTP server picks the names of the files it lists. A name with backslashes
// must not turn a download into a write outside the chosen folder, and a download over an
// existing file asks first. Throwaway local server, isolated profile.
const userDataDir = mkdtempSync(path.join(tmpdir(), 'nexus-e2e-dlnames-'));
const outerDir = mkdtempSync(path.join(tmpdir(), 'nexus-e2e-dlouter-'));
const localDir = path.join(outerDir, 'inner');
const remoteDir = mkdtempSync(path.join(tmpdir(), 'nexus-e2e-dlremote-'));
const PASSWORD = 'e2e-Correct-Horse-42!';
/** On Windows this resolves from `inner` to `outerDir/escaped.cmd`. */
const HOSTILE = 'sub\\..\\..\\escaped.cmd';
const REPORT = 'report.txt';
/** Names with a line break and with a text-direction character (#7460), and how they show. */
const LINE_BREAK = 'notes\nmore.txt';
const LINE_BREAK_SHOWN = 'notes[U+000A]more.txt';
const DIRECTION = 'invoice\u202etxt.exe';
const DIRECTION_SHOWN = 'invoice[U+202E]txt.exe';
const executablePath = process.env.NEXUS_E2E_EXECUTABLE;

let server: TestServer;
let app: ElectronApplication | undefined;

test.beforeAll(async () => {
  mkdirSync(localDir);
  writeFileSync(path.join(remoteDir, REPORT), 'from the server');
  server = await startTestServer({
    root: remoteDir,
    virtualFiles: {
      [HOSTILE]: Buffer.from('echo pwned\r\n'),
      [LINE_BREAK]: Buffer.from('x'),
      [DIRECTION]: Buffer.from('x'),
    },
  });
});

test.afterAll(async () => {
  await app?.close().catch(() => {});
  await server?.close();
  removeDirs(userDataDir, outerDir, remoteDir);
});

const remoteFile = (page: Page, name: string) =>
  page
    .getByRole('listbox', { name: 'Remote files' })
    .getByRole('option', { name, exact: true });

async function download(page: Page, name: string): Promise<void> {
  await remoteFile(page, name).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Download' }).click();
}

test('SFTP downloads refuse unsafe names and ask before replacing a file', async () => {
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
  const page = await app.firstWindow();

  await page.getByRole('button', { name: 'Create Your First Vault' }).click();
  await page.getByPlaceholder('My Vault').fill('E2E Download Names');
  await page.getByPlaceholder('Choose a strong password').fill(PASSWORD);
  await page.getByPlaceholder('Repeat your password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Create Vault', exact: true }).click();
  await expect(page.getByText('No connections yet')).toBeVisible({ timeout: 30_000 });

  await page.getByRole('button', { name: 'SFTP', exact: true }).click();
  await page.getByRole('button', { name: 'New Host' }).click();
  await page.getByPlaceholder('My Server').fill('E2E Hostile Server');
  await page.getByPlaceholder('192.168.1.1 or example.com').fill(server.host);
  await page.getByPlaceholder('22').fill(String(server.port));
  await page.getByPlaceholder('root').fill(server.username);
  await page.getByPlaceholder('Enter password').fill(server.password);
  await page.getByRole('button', { name: 'Create Host' }).click();

  await page
    .getByRole('button', { name: /E2E Hostile Server/ })
    .first()
    .click();
  await page
    .getByRole('button', { name: 'Accept Once' })
    .click({ timeout: 15_000 })
    .catch(() => {});

  await page.getByRole('button', { name: 'Edit local path' }).click();
  const pathInput = page.getByRole('textbox', { name: 'Local path' });
  await pathInput.fill(localDir);
  await pathInput.press('Enter');

  // 1. The backslash name is listed, but downloading it is refused and writes nothing.
  await expect(remoteFile(page, HOSTILE)).toBeVisible({ timeout: 15_000 });
  await download(page, HOSTILE);
  await expect(
    page.getByRole('alert').filter({ hasText: 'Refused to download' })
  ).toBeVisible();
  await expect(
    page.getByRole('alert').filter({ hasText: 'path separator' })
  ).toBeVisible();
  expect(readdirSync(localDir)).toEqual([]);
  expect(readdirSync(outerDir)).toEqual(['inner']);
  expect(existsSync(path.join(outerDir, 'escaped.cmd'))).toBe(false);

  // 2. A file of the same name exists: the download asks. Keep both saves "report (1).txt".
  const mine = path.join(localDir, REPORT);
  writeFileSync(mine, 'my own copy');
  const dialog = page.getByRole('dialog', { name: 'File already exists' });

  await download(page, REPORT);
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(REPORT);
  await dialog.getByRole('button', { name: 'Keep both' }).click();
  await expect(dialog).toBeHidden();
  const copy = path.join(localDir, 'report (1).txt');
  await expect
    .poll(() => existsSync(copy) && readFileSync(copy, 'utf8'))
    .toBe('from the server');
  expect(readFileSync(mine, 'utf8')).toBe('my own copy');

  // 3. Skip leaves everything as it was.
  await download(page, REPORT);
  await dialog.getByRole('button', { name: 'Skip' }).click();
  await expect(dialog).toBeHidden();
  expect(readFileSync(mine, 'utf8')).toBe('my own copy');

  // 4. Overwrite: main asks too, as this folder didn't come from the folder dialog (#7465).
  const answerMain = (response: number) =>
    app!.evaluate(({ dialog: native }, answer) => {
      const g = globalThis as unknown as { __asked: string[] };
      g.__asked ??= [];
      native.showMessageBox = (async (...args: unknown[]) => {
        g.__asked.push((args.at(-1) as { message: string }).message);
        return { response: answer, checkboxChecked: false };
      }) as typeof native.showMessageBox;
    }, response);
  const asked = () => app!.evaluate(() => (globalThis as unknown as { __asked: string[] }).__asked);
  await answerMain(0);
  await download(page, REPORT);
  await dialog.getByRole('button', { name: 'Overwrite' }).click();
  await expect.poll(async () => (await asked()).length).toBe(1);
  expect((await asked())[0]).toContain(REPORT);
  expect(readFileSync(mine, 'utf8')).toBe('my own copy');

  await answerMain(1);
  await download(page, REPORT);
  await dialog.getByRole('button', { name: 'Overwrite' }).click();
  await expect.poll(() => readFileSync(mine, 'utf8')).toBe('from the server');
  await expect
    .poll(() => readdirSync(localDir).sort())
    .toEqual(['report (1).txt', REPORT]);

  // 5. Characters that act instead of showing are written out in the list (#7460). A path with
  // control characters isn't copied, and a name with direction characters isn't saved.
  await page.evaluate(() => {
    const w = window as unknown as { __copied: string[] };
    w.__copied = [];
    Object.defineProperty(navigator.clipboard, 'writeText', {
      configurable: true,
      value: async (text: string) => void w.__copied.push(text),
    });
  });
  const copied = () =>
    page.evaluate(() => (window as unknown as { __copied: string[] }).__copied);
  const copyPath = async (name: string) => {
    await remoteFile(page, name).click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Copy path' }).click();
  };
  await copyPath(LINE_BREAK_SHOWN);
  await expect(
    page.getByRole('alert').filter({ hasText: 'Path not copied' })
  ).toBeVisible();
  expect(await copied()).toEqual([]);
  await copyPath(REPORT);
  await expect.poll(async () => (await copied()).length).toBe(1);
  expect((await copied())[0]).toContain(REPORT);

  await download(page, DIRECTION_SHOWN);
  await expect(
    page.getByRole('alert').filter({ hasText: 'change the direction' })
  ).toBeVisible();
  expect(readdirSync(localDir).sort()).toEqual(['report (1).txt', REPORT]);

  // 6. Dropping rows on the other pane uploads them; paths in drag data that no row of this app
  // put there do nothing (#7466).
  writeFileSync(path.join(localDir, 'kept.txt'), 'kept');
  writeFileSync(path.join(localDir, 'dragged.txt'), 'dragged');
  const localPane = page.getByRole('region', { name: 'Local files' });
  await localPane.getByRole('button', { name: 'Refresh' }).click();
  await expect(
    localPane.getByRole('option', { name: 'dragged.txt', exact: true })
  ).toBeVisible();
  await page.evaluate((keptPath) => {
    const type = 'application/x-nexus-sftp-local';
    const remote = document.querySelector('section[aria-label="Remote files"]')!;
    const row = document.querySelector('[role="option"][aria-label="dragged.txt"]')!;
    const fire = (el: Element, name: string, dataTransfer: DataTransfer) =>
      el.dispatchEvent(new DragEvent(name, { dataTransfer, bubbles: true, cancelable: true }));

    const foreign = new DataTransfer();
    foreign.setData(type, JSON.stringify([keptPath]));
    fire(remote, 'drop', foreign);

    const own = new DataTransfer();
    fire(row, 'dragstart', own);
    fire(remote, 'drop', foreign); // also not while one of our own rows is being dragged
    fire(remote, 'drop', own);
    fire(row, 'dragend', own);
  }, path.join(localDir, 'kept.txt'));
  const uploaded = path.join(remoteDir, 'dragged.txt');
  await expect
    .poll(() => existsSync(uploaded) && readFileSync(uploaded, 'utf8'))
    .toBe('dragged');
  expect(readdirSync(remoteDir).sort()).toEqual(['dragged.txt', REPORT]);
});
