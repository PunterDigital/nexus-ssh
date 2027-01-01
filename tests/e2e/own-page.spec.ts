import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import { mkdtempSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { removeDirs } from '../fixtures/temp-dirs';

// #7504: main answers only the page that comes from the app's own local server. Isolated profile.
const userDataDir = mkdtempSync(path.join(tmpdir(), 'nexus-e2e-page-'));
const executablePath = process.env.NEXUS_E2E_EXECUTABLE;

let app: ElectronApplication | undefined;
let other: http.Server | undefined;

test.afterAll(async () => {
  await app?.close().catch(() => {});
  other?.close();
  removeDirs(userDataDir);
});

test("only the app's own page can call the main process", async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' }).end('<h1>another page</h1>');
  });
  other = server;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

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
  await expect(page.getByRole('button', { name: 'Create Your First Vault' })).toBeVisible();
  const ask = () =>
    page.evaluate(() =>
      window.nexus.vault.current().then(
        () => 'answered',
        (err: Error) => err.message
      )
    );
  expect(new URL(page.url()).hostname).toBe('localhost');
  expect(await ask()).toBe('answered');

  const own = page.url();
  await page.goto(`http://localhost:${port}/`);
  await expect(page.getByRole('heading', { name: 'another page' })).toBeVisible();
  expect(await ask()).toContain('Refused');

  await page.goto(own);
  await expect(page.getByRole('button', { name: 'Create Your First Vault' })).toBeVisible();
  expect(await ask()).toBe('answered');
});
