// ============================================================
// Nexus SSH Client — App update logic (no Electron imports, so it's unit-testable)
// The Electron wiring lives in ./index.ts.
// ============================================================

import type { UpdateMode, UpdateStatus } from '../../shared/types';

/** Compare two semver strings ("v" prefix allowed). <0 if a is older, 0 if equal, >0 if newer. */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => {
    const [core, pre = ''] = v.trim().replace(/^v/i, '').split('-', 2);
    const nums = core.split('.').map((n) => parseInt(n, 10) || 0);
    while (nums.length < 3) nums.push(0);
    return { nums, pre };
  };
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] - pb.nums[i];
  }
  // 1.0.0-beta < 1.0.0
  if (pa.pre === pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  return pa.pre < pb.pre ? -1 : 1;
}

export interface UpdateModeInput {
  platform: NodeJS.Platform;
  isPackaged: boolean;
  /** NEXUS_USER_DATA_DIR is set: an E2E / throwaway profile. */
  isolatedProfile: boolean;
  /** NEXUS_UPDATE_IN_TEST_PROFILE=1: check anyway (manual test of a packaged build's real updater). */
  allowInTestProfile?: boolean;
  /** NEXUS_DISABLE_UPDATES=1. */
  disabledByEnv: boolean;
  /** NEXUS_UPDATE_TEST_URL: E2E points `notify` mode at a local feed. */
  testFeedUrl?: string;
}

/**
 * What this build can do about updates. Only installed (packaged) builds check, and never with
 * a test profile, so E2E runs of the packaged app don't reach GitHub. Windows installs updates;
 * macOS can't (Squirrel.Mac refuses unsigned apps), so it only notifies.
 */
export function resolveUpdateMode(input: UpdateModeInput): UpdateMode {
  if (input.disabledByEnv) return 'off';
  if (input.testFeedUrl) return 'notify';
  if (!input.isPackaged) return 'off';
  if (input.isolatedProfile && !input.allowInTestProfile) return 'off';
  return input.platform === 'win32' ? 'install' : 'notify';
}

/** The parts of electron-updater's AppUpdater this module uses. */
export interface InstallUpdater {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  // never[] accepts a listener of any shape; each call site types the payload it expects.
  on(event: string, listener: (...args: never[]) => void): unknown;
  checkForUpdates(): Promise<unknown>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
  /** Runs the downloaded installer now, without quitting the app. */
  install(isSilent?: boolean, isForceRunAfter?: boolean): boolean;
}

export interface UpdaterDeps {
  mode: UpdateMode;
  currentVersion: string;
  /** `install` mode: electron-updater's autoUpdater (loaded lazily, on the first check). */
  loadInstaller: () => Promise<InstallUpdater>;
  /** `install` mode: throws unless the downloaded installer carries our signature (#7473). */
  verifyDownload: (update: { version: string; file: string }) => Promise<void>;
  /** `notify` mode: the latest published version, null while it has no download for this platform. */
  fetchLatestVersion: () => Promise<string | null>;
  /** Push a status change to the renderer. */
  send: (status: UpdateStatus) => void;
  log: (message: string) => void;
}

export class Updater {
  private status: UpdateStatus;
  private installer: InstallUpdater | null = null;
  private inFlight: Promise<UpdateStatus> | null = null;
  private autoInstall = false;

  constructor(private readonly deps: UpdaterDeps) {
    this.status = { state: 'idle', mode: deps.mode };
  }

  get mode(): UpdateMode {
    return this.deps.mode;
  }

  /**
   * "Install updates automatically" (#4681). In `install` mode a downloaded update then installs
   * when the app quits (`installOnQuit` reads it then, so a change applies at once). Nothing
   * restarts the app. Other modes can't install, so it stays off there.
   */
  setAutoInstall(on: boolean): void {
    this.autoInstall = on && this.deps.mode === 'install';
    if (this.status.state === 'downloaded') {
      this.setStatus({ ...this.status, autoInstall: this.autoInstall });
    }
  }

  getStatus(): UpdateStatus {
    return this.status;
  }

  /**
   * Check for a newer version. Never throws: failures (no network, GitHub down) become an
   * `error` status and a log line. Concurrent calls share one check.
   */
  check(): Promise<UpdateStatus> {
    if (this.deps.mode === 'off') return Promise.resolve(this.status);
    // Already downloaded: nothing more to fetch until the user restarts.
    if (this.status.state === 'downloaded') return Promise.resolve(this.status);
    if (!this.inFlight) {
      this.inFlight = this.runCheck().finally(() => {
        this.inFlight = null;
      });
    }
    return this.inFlight;
  }

  /** Restart into the downloaded update (`install` mode only). */
  install(): void {
    if (this.status.state !== 'downloaded' || !this.installer) {
      throw new Error('No update has been downloaded yet.');
    }
    this.deps.log(`[updater] restarting to install v${this.status.version}`);
    // Silent installer run, then relaunch the app.
    this.installer.quitAndInstall(true, true);
  }

  /**
   * The app is quitting: run a downloaded and verified update if the setting is on. Our own step
   * instead of electron-updater's `autoInstallOnAppQuit`, which knows nothing of our signature and
   * only works when it was already on as the download finished.
   */
  installOnQuit(exitCode: number): void {
    if (exitCode !== 0 || !this.autoInstall) return;
    if (this.status.state !== 'downloaded' || !this.installer) return;
    this.deps.log(`[updater] installing v${this.status.version} on quit`);
    // Does nothing if "Restart to update" already started the installer.
    this.installer.install(true, false);
  }

  private setStatus(status: UpdateStatus): void {
    this.status = status;
    this.deps.send(status);
  }

  private async runCheck(): Promise<UpdateStatus> {
    const { mode } = this.deps;
    this.setStatus({ state: 'checking', mode });
    try {
      if (mode === 'install') {
        const installer = await this.getInstaller();
        await installer.checkForUpdates();
        // The events below set the status. If none fired (shouldn't happen), stay honest.
        if (this.status.state === 'checking') this.setStatus({ state: 'up-to-date', mode });
      } else {
        const latest = await this.deps.fetchLatestVersion();
        if (latest !== null && compareVersions(latest, this.deps.currentVersion) > 0) {
          this.setStatus({ state: 'available', mode, version: latest.replace(/^v/i, '') });
        } else {
          this.setStatus({ state: 'up-to-date', mode });
        }
      }
    } catch (err) {
      this.fail(err);
    }
    return this.status;
  }

  private fail(err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    this.deps.log(`[updater] update check failed: ${message}`);
    // A failed background re-check must not hide an update that's already downloaded.
    if (this.status.state !== 'downloaded') {
      this.setStatus({ state: 'error', mode: this.deps.mode, message });
    }
  }

  private async getInstaller(): Promise<InstallUpdater> {
    if (this.installer) return this.installer;
    const installer = await this.deps.loadInstaller();
    const { mode } = this.deps;
    installer.autoDownload = true;
    // Never by itself: only install() and installOnQuit() run an installer, after the signature check.
    installer.autoInstallOnAppQuit = false;
    installer.on('update-available', (info: { version: string }) =>
      this.setStatus({ state: 'available', mode, version: info.version }),
    );
    installer.on('update-not-available', () => this.setStatus({ state: 'up-to-date', mode }));
    installer.on('update-downloaded', (info: { version: string; downloadedFile: string }) => {
      // `downloaded` is what makes an update installable, so it's only set after the check. A
      // failure is tried again on the next check (electron-updater keeps the file).
      this.deps.verifyDownload({ version: info.version, file: info.downloadedFile }).then(
        () =>
          this.setStatus({
            state: 'downloaded',
            mode,
            version: info.version,
            autoInstall: this.autoInstall,
          }),
        (err: unknown) => this.fail(err),
      );
    });
    installer.on('error', (err: unknown) => this.fail(err));
    this.installer = installer;
    return installer;
  }
}

/**
 * Background checks: one shortly after launch, then on an interval. Reads the setting before
 * each check, so turning it off in Settings takes effect without a restart.
 */
export function scheduleUpdateChecks(opts: {
  updater: Pick<Updater, 'check' | 'mode'>;
  isEnabled: () => Promise<boolean>;
  firstDelayMs: number;
  intervalMs: number;
  timers?: {
    setTimeout: (fn: () => void, ms: number) => unknown;
    setInterval: (fn: () => void, ms: number) => unknown;
  };
}): void {
  if (opts.updater.mode === 'off') return;
  const timers = opts.timers ?? { setTimeout, setInterval };
  const tick = async () => {
    try {
      if (await opts.isEnabled()) await opts.updater.check();
    } catch {
      // check() never throws; isEnabled() failing just skips this round.
    }
  };
  timers.setTimeout(() => {
    void tick();
    timers.setInterval(() => void tick(), opts.intervalMs);
  }, opts.firstDelayMs);
}

/**
 * `notify` mode: read the latest release's version from the GitHub API (or a test feed). With
 * `assetSuffix`, null until the release has such a file: the .dmg files can follow hours later (#7473).
 */
export async function fetchLatestReleaseVersion(
  url: string,
  userAgent: string,
  fetchImpl: typeof fetch = fetch,
  assetSuffix?: string,
): Promise<string | null> {
  const res = await fetchImpl(url, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': userAgent },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Release lookup failed: HTTP ${res.status}`);
  const body = (await res.json()) as { tag_name?: unknown; assets?: Array<{ name: string }> };
  if (typeof body.tag_name !== 'string' || !/^v?\d+\.\d+\.\d+/.test(body.tag_name)) {
    throw new Error('Release lookup returned no version');
  }
  if (assetSuffix && !body.assets?.some((a) => a.name.endsWith(assetSuffix))) return null;
  return body.tag_name.replace(/^v/i, '');
}
