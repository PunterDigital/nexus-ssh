import {
  app,
  BrowserWindow,
  Menu,
  ipcMain,
  session,
} from 'electron';
import path from 'path';
import { appMenuTemplate } from './app-menu';
import { registerAllHandlers } from './ipc/index';
import { hardwareKeyManager } from './hardware-key/index';
import { noteOsKeyAtStart } from './hardware-key/os-key';
import { initSodium, warmKdfWorker } from './kdf';
import { vaultEngine } from './vault/index';
import { sshManager } from './ssh/index';
import { hostKeyPrompter } from './ssh/host-key';
import { sftpManager } from './sftp/index';
import { syncEngine } from './sync/engine';
import { initSyncSchedule, stopSyncSchedule } from './sync/schedule';
import { securityManager } from './security';
import { sessionGuard } from './security/session-guard';
import { getCSPHeader } from './security/csp';
import { guardIpc } from './security/ipc-guard';
import { isPermissionAllowed } from './security/paths';
import { startRendererServer, type RendererServer } from './security/renderer-server';
import { testHooks } from './test-hooks';
import { setUpdaterWindow, startUpdateChecks } from './updater/index';

const hooks = testHooks();

// Start-up marks (#5665), printed for test profiles: main start → app ready → ready-to-show.
const startedAt = process.hrtime.bigint();
const sinceStart = () => Number((process.hrtime.bigint() - startedAt) / 1_000_000n);
const startupMarks: Array<[string, number]> = [];
function markStartup(name: string): void {
  startupMarks.push([name, sinceStart()]);
  if (name === 'ready-to-show' && hooks.userDataDir) {
    // eslint-disable-next-line no-console -- E2E reads this line (startup timings, #5665)
    console.log(`[nexus-startup] ${startupMarks.map(([n, ms]) => `${n}=${ms}ms`).join(' ')}`);
  }
}

let mainWindow: BrowserWindow | null = null;
// Serves the built renderer from http://localhost:<port>, which WebAuthn needs.
let rendererServer: RendererServer | null = null;

// E2E tests run the unpackaged app against the built renderer, with an isolated profile.
const isDev = !app.isPackaged && !hooks.builtRenderer;
const DEV_ORIGIN = 'http://localhost:5173';

/** The origin of the app's own page: the only one that may load and make IPC calls (#7504). */
const appOrigin = () => (isDev ? DEV_ORIGIN : (rendererServer?.origin ?? null));

if (hooks.userDataDir) {
  app.setPath('userData', hooks.userDataDir);
}

// A test profile is an E2E run, which may happen while Shay uses the PC (or games, fullscreen).
// Its window opens without taking focus and stays off the taskbar (#4616). Chromium would
// throttle a window that sits behind another app, which stalls the tests, so that is off too.
const isTestProfile = !!hooks.userDataDir;
if (isTestProfile) {
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
  app.commandLine.appendSwitch('disable-renderer-backgrounding');
  // Never the real login keychain: it holds the installed app's key, and macOS asks for the
  // login password for every new ad-hoc signed build, once per running copy (Dec 24).
  if (process.platform === 'darwin') app.commandLine.appendSwitch('use-mock-keychain');
}

/**
 * Point everything that sends to the window at this one. Runs for every window: on macOS the
 * window can be closed and opened again while the app keeps running (#7436).
 */
function registerWindow(win: BrowserWindow): void {
  sshManager.setMainWindow(win);
  hostKeyPrompter.setMainWindow(win);
  sftpManager.setMainWindow(win);
  syncEngine.setMainWindow(win);
  setUpdaterWindow(win);
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    title: 'Nexus',
    show: false,
    skipTaskbar: isTestProfile,
    backgroundColor: '#1a1b2e',
    titleBarStyle: 'hiddenInset',
    // macOS: centred in the 44 px header, which keeps its left side free for them (.app-header
    // in globals.css, #6149).
    trafficLightPosition: { x: 14, y: 15 },
    webPreferences: {
      backgroundThrottling: !isTestProfile,
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      experimentalFeatures: false,
      // Only a development build has the developer tools (#7438).
      devTools: !app.isPackaged,
    },
  });

  registerWindow(mainWindow);
  securityManager.lockWithPage(mainWindow.webContents);

  // Set Content-Security-Policy headers. Anything on the app's origin must come from its own
  // server (#7504); a response without that server's header is dropped.
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    if (
      rendererServer &&
      new URL(details.url).origin === rendererServer.origin &&
      !rendererServer.isOwnResponse(details.responseHeaders)
    ) {
      console.error("Refused a page or file that is not from the app's own server.");
      callback({ cancel: true });
      return;
    }
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [getCSPHeader()],
      },
    });
  });

  // Permissions (#5612): the renderer gets only the clipboard (terminal copy/paste).
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(isPermissionAllowed(permission));
  });
  session.defaultSession.setPermissionCheckHandler((_wc, permission) =>
    isPermissionAllowed(permission),
  );

  // Prevent new window creation
  mainWindow.webContents.setWindowOpenHandler(() => {
    return { action: 'deny' };
  });

  // Prevent navigation away from the app
  mainWindow.webContents.on('will-navigate', (event) => {
    event.preventDefault();
  });

  // Load the renderer
  if (isDev) {
    mainWindow.loadURL(DEV_ORIGIN);
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  } else if (rendererServer) {
    mainWindow.loadURL(`${rendererServer.origin}/index.html`);
  }

  // Show window when ready to avoid visual flash
  mainWindow.once('ready-to-show', () => {
    markStartup('ready-to-show');
    if (isTestProfile) mainWindow?.showInactive();
    else mainWindow?.show();
  });

  // macOS hides the window buttons in full screen, so the header takes their space back (#6149).
  const win = mainWindow;
  win.on('enter-full-screen', () => win.webContents.send('window:full-screen', true));
  win.on('leave-full-screen', () => win.webContents.send('window:full-screen', false));

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// Register all IPC handlers. The guard comes first, so that it covers every one of them.
function setupIPC(): void {
  guardIpc(ipcMain, appOrigin);
  registerAllHandlers();
}

// Security manager handles power-monitor events (suspend/lock → vault lock,
// resume/unlock → idle timer reset) as well as idle-timeout auto-lock.
// The renderer is notified via 'security:vault-locked' when the vault is locked.

// App lifecycle
app.whenReady().then(async () => {
  markStartup('ready');
  if (process.platform === 'win32') {
    noteOsKeyAtStart(app.getPath('userData'));
    void hardwareKeyManager.keepOldOsKey(); // never rejects
  }
  // libsodium (a 1.5 MB WASM compile) loads while the window does: every caller awaits
  // initSodium() itself before using it (#5665).
  const sodiumReady = initSodium();

  // Start the loopback renderer server so the production renderer is served
  // from a "localhost" origin (required by WebAuthn for hardware-key unlock).
  if (!isDev) {
    rendererServer = await startRendererServer(path.resolve(__dirname, '..', 'renderer'));
  }

  // Register IPC handlers (must happen before windows send invoke calls)
  setupIPC();
  sessionGuard.init();

  Menu.setApplicationMenu(
    Menu.buildFromTemplate(
      appMenuTemplate({ platform: process.platform, packaged: app.isPackaged }),
    ),
  );

  // Create the main window
  createWindow();
  // Argon2id runs in a worker (#5661): start it now so the first unlock doesn't wait for it to start.
  warmKdfWorker();
  await sodiumReady;

  // Initialise security monitoring (idle auto-lock, power-monitor listeners)
  securityManager.init();

  // Syncs by interval and after an unlock (#7444)
  initSyncSchedule();

  // Background update checks (installed builds only; never blocks startup)
  startUpdateChecks();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});

// Cleanup on quit — destroy vault, SSH sessions, SFTP, sync, and security
let quitPrepared = false;
app.on('before-quit', async (event) => {
  // A secret we copied doesn't outlive the app (#5612), and the sync of a vault that was just
  // locked gets a few seconds to finish (#7447). Both are async, so the first quit waits for
  // them and then quits again.
  if (!quitPrepared && (securityManager.hasCopiedSecret() || syncEngine.hasLockPush())) {
    quitPrepared = true;
    event.preventDefault();
    void Promise.allSettled([
      securityManager.clearCopiedSecretNow(),
      syncEngine.lockPushSettled(5_000),
    ]).finally(() => app.quit());
    return;
  }
  securityManager.destroy();
  stopSyncSchedule();
  try {
    await syncEngine.disconnect();
  } catch {
    // Best-effort cleanup
  }
  sftpManager.destroyAll();
  sshManager.destroyAll();
  vaultEngine.destroy();
  // The reference stays: the window can still be closing.
  rendererServer?.close();
});

// Security: prevent additional webContents creation
app.on('web-contents-created', (_event, contents) => {
  contents.on('will-attach-webview', (event) => {
    event.preventDefault();
  });
});
