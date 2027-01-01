import {
  test,
  expect,
  _electron as electron,
  type ElectronApplication,
  type Page,
} from '@playwright/test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { removeDirs } from '../fixtures/temp-dirs';

// macOS draws the window's close/minimise/zoom buttons over the app's own header (#6149):
// the header leaves room for them, gives it back in full screen, and moves the window.
const userDataDir = mkdtempSync(path.join(tmpdir(), 'nexus-e2e-mac-'));
const executablePath = process.env.NEXUS_E2E_EXECUTABLE;
const PASSWORD = 'e2e-Mac-Buttons-61!';
/** Three 14 px buttons, 23 px apart: they end this far right of trafficLightPosition.x. */
const BUTTONS_WIDTH = 2 * 23 + 14;

test.skip(process.platform !== 'darwin', 'only macOS puts window buttons on the header');

let app: ElectronApplication | undefined;

test.afterAll(async () => {
  await app?.close().catch(() => {});
  removeDirs(userDataDir);
});

const logoLeft = (page: Page) =>
  page.evaluate(() => document.querySelector('header span')!.getBoundingClientRect().left);

test('the header keeps clear of the window buttons and can be dragged', async () => {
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
  await page.getByPlaceholder('My Vault').fill('Mac Vault');
  await page.getByPlaceholder('Choose a strong password').fill(PASSWORD);
  await page.getByPlaceholder('Repeat your password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Create Vault', exact: true }).click();
  await expect(page.getByText('No connections yet')).toBeVisible({ timeout: 30_000 });

  const buttons = await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].getWindowButtonPosition()
  );
  expect(buttons).not.toBeNull();
  const buttonsEnd = buttons!.x + BUTTONS_WIDTH;

  const clearOfButtons = async () => {
    expect(await page.locator('header span').first().textContent()).toBe('Nexus');
    expect(await logoLeft(page)).toBeGreaterThanOrEqual(buttonsEnd + 8);
  };
  await clearOfButtons();
  // They're level with the header, not hanging out of it.
  const header = (await page.locator('header').boundingBox())!;
  expect(buttons!.y).toBeGreaterThanOrEqual(header.y);
  expect(buttons!.y + 14).toBeLessThanOrEqual(header.y + header.height);

  // At the minimum size, with the sidebar collapsed, and with the smallest interface font.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(900, 600));
  await clearOfButtons();
  await page.getByRole('button', { name: 'Collapse sidebar' }).click();
  await clearOfButtons();
  await page.evaluate(() => { document.documentElement.style.fontSize = '12px'; });
  await clearOfButtons();
  await page.evaluate(() => { document.documentElement.style.fontSize = '16px'; });

  // The header moves the window; its buttons still get their clicks.
  const region = (selector: string) =>
    page.locator(selector).first().evaluate((el) =>
      getComputedStyle(el).getPropertyValue('-webkit-app-region')
    );
  expect(await region('header')).toBe('drag');
  expect(await region('header button[aria-label="Lock vault"]')).toBe('no-drag');
  expect(await region('header button[aria-label="Settings"]')).toBe('no-drag');

  // Full screen hides the buttons, so the logo moves back to the edge. The events are emitted:
  // really going full screen would take over the display of whoever is using this Mac.
  const emit = (name: string) =>
    app!.evaluate(({ BrowserWindow }, event) => {
      BrowserWindow.getAllWindows()[0].emit(event);
    }, name);
  await emit('enter-full-screen');
  await expect.poll(() => logoLeft(page)).toBeLessThan(20);
  await emit('leave-full-screen');
  await expect.poll(() => logoLeft(page)).toBeGreaterThanOrEqual(buttonsEnd + 8);
});
