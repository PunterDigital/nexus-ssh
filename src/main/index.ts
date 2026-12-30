import {
  app,
  BrowserWindow,
  Menu,
  session,
} from 'electron';
import http from 'http';
import { promises as fsp, createReadStream } from 'fs';
import path from 'path';
import { appMenuTemplate } from './app-menu';
import { registerAllHandlers } from './ipc/index';
import { initSodium, warmKdfWorker } from './kdf';
import { vaultEngine } from './vault/index';
import { sshManager } from './ssh/index';
import { hostKeyPrompter } from './ssh/host-key';
import { sftpManager } from './sftp/index';
import { syncEngine } from './sync/engine';
import { securityManager } from './security';
import { sessionGuard } from './security/session-guard';
import { getCSPHeader } from './security/csp';
import { isInsideRoot, isPermissionAllowed } from './security/paths';
import { setUpdaterWindow, startUpdateChecks } from './updater/index';

// Start-up marks (#5665), printed for test profiles: main start → app ready → ready-to-show.
const startedAt = process.hrtime.bigint();
const sinceStart = () => Number((process.hrtime.bigint() - startedAt) / 1_000_000n);
const startupMarks: Array<[string, number]> = [];
function markStartup(name: string): void {
  startupMarks.push([name, sinceStart()]);
  if (name === 'ready-to-show' && process.env.NEXUS_USER_DATA_DIR) {
    // eslint-disable-next-line no-console -- E2E reads this line (startup timings, #5665)
    console.log(`[nexus-startup] ${startupMarks.map(([n, ms]) => `${n}=${ms}ms`).join(' ')}`);
  }
}

let mainWindow: BrowserWindow | null = null;
let localServer: http.Server | null = null;
let rendererOrigin: string | null = null;

// E2E tests run the unpackaged app against the built renderer, with an isolated profile.
const isDev = !app.isPackaged && process.env.NEXUS_USE_BUILT_RENDERER !== '1';
if (process.env.NEXUS_USER_DATA_DIR) {
  app.setPath('userData', process.env.NEXUS_USER_DATA_DIR);
}

// A test profile is an E2E run, which may happen while Shay uses the PC (or games, fullscreen).
// Its window opens without taking focus and stays off the taskbar (#4616). Chromium would
// throttle a window that sits behind another app, which stalls the tests, so that is off too.
const isTestProfile = !!process.env.NEXUS_USER_DATA_DIR;
if (isTestProfile) {
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
  app.commandLine.appendSwitch('disable-renderer-backgrounding');
  // Never the real login keychain: it holds the installed app's key, and macOS asks for the
  // login password for every new ad-hoc signed build, once per running copy (Dec 24).
  if (process.platform === 'darwin') app.commandLine.appendSwitch('use-mock-keychain');
}

// WebAuthn (used for hardware-key vault unlock) requires the renderer's
// origin to be HTTPS-with-valid-cert, "localhost" HTTP, or an extension page.
// Custom protocol schemes — even those marked secure: true — do NOT satisfy
// Chromium's WebAuthn origin check. We therefore serve the production
// renderer from a loopback-only HTTP server bound to 127.0.0.1 on an
// OS-assigned ephemeral port. The WebAuthn RP ID becomes "localhost".
const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
};

async function startRendererServer(): Promise<string> {
  const rendererRoot = path.resolve(__dirname, '..', 'renderer');
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const requestedPath = decodeURIComponent(
        url.pathname === '/' ? '/index.html' : url.pathname,
      );
      const filePath = path.normalize(path.join(rendererRoot, requestedPath));
      if (!isInsideRoot(rendererRoot, filePath)) {
        res.writeHead(403).end('Forbidden');
        return;
      }
      const stat = await fsp.stat(filePath).catch(() => null);
      if (!stat || !stat.isFile()) {
        res.writeHead(404).end('Not Found');
        return;
      }
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream',
        'Content-Length': stat.size,
      });
      createReadStream(filePath).pipe(res);
    } catch {
      res.writeHead(500).end('Internal Server Error');
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind renderer server');
  }
  localServer = server;
  return `http://localhost:${address.port}`;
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

  // Set Content-Security-Policy headers
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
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
    mainWindow.loadURL('http://localhost:5173');
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  } else if (rendererOrigin) {
    mainWindow.loadURL(`${rendererOrigin}/index.html`);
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

// Register all IPC handlers
function setupIPC(): void {
  registerAllHandlers();
}

// Security manager handles power-monitor events (suspend/lock → vault lock,
// resume/unlock → idle timer reset) as well as idle-timeout auto-lock.
// The renderer is notified via 'security:vault-locked' when the vault is locked.

// App lifecycle
app.whenReady().then(async () => {
  markStartup('ready');
  // libsodium (a 1.5 MB WASM compile) loads while the window does: every caller awaits
  // initSodium() itself before using it (#5665).
  const sodiumReady = initSodium();

  // Start the loopback renderer server so the production renderer is served
  // from a "localhost" origin (required by WebAuthn for hardware-key unlock).
  if (!isDev) {
    rendererOrigin = await startRendererServer();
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
  syncEngine.stopAutoSync();
  try {
    await syncEngine.disconnect();
  } catch {
    // Best-effort cleanup
  }
  sftpManager.destroyAll();
  sshManager.destroyAll();
  vaultEngine.destroy();
  if (localServer) {
    localServer.close();
    localServer = null;
  }
});

// Security: prevent additional webContents creation
app.on('web-contents-created', (_event, contents) => {
  contents.on('will-attach-webview', (event) => {
    event.preventDefault();
  });
});
