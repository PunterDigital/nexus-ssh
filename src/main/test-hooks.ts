/**
 * The NEXUS_ environment variables that tests use (#7478). This is the only file that reads them, and only
 * `pnpm build:test` compiles that part in: esbuild fills in `__TEST_BUILD__`. In a released build they
 * don't exist. `scripts/check-release-build.mjs` checks that on the packaged app.
 */
declare const __TEST_BUILD__: boolean;

export interface TestHooks {
  /** NEXUS_USER_DATA_DIR: a throwaway profile. Its window never takes focus. */
  userDataDir?: string;
  /** NEXUS_USE_BUILT_RENDERER=1: an unpackaged app loads dist/renderer instead of Vite. */
  builtRenderer?: boolean;
  /** NEXUS_DISABLE_IDLE_LOCK=1, with a test profile only (#5612). */
  noIdleLock?: boolean;
  /** NEXUS_TRASH_DIR, with a test profile only: deleted vaults go there instead of the Recycle Bin. */
  trashDir?: string;
  /** NEXUS_UPDATE_TEST_URL: the update check asks this address and only notifies. */
  updateUrl?: string;
  /** NEXUS_UPDATE_IN_TEST_PROFILE=1: the real update check, also with a test profile. */
  updateInTestProfile?: boolean;
  /** NEXUS_DISABLE_UPDATES=1 */
  noUpdates?: boolean;
}

export function testHooks(): TestHooks {
  if (__TEST_BUILD__) {
    const env = process.env;
    const userDataDir = env.NEXUS_USER_DATA_DIR || undefined;
    return {
      userDataDir,
      builtRenderer: env.NEXUS_USE_BUILT_RENDERER === '1',
      noIdleLock: env.NEXUS_DISABLE_IDLE_LOCK === '1' && !!userDataDir,
      trashDir: userDataDir ? env.NEXUS_TRASH_DIR || undefined : undefined,
      updateUrl: env.NEXUS_UPDATE_TEST_URL || undefined,
      updateInTestProfile: env.NEXUS_UPDATE_IN_TEST_PROFILE === '1',
      noUpdates: env.NEXUS_DISABLE_UPDATES === '1',
    };
  }
  return {};
}
