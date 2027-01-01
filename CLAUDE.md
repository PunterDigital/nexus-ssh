# Nexus SSH — project notes for Claude

Electron SSH client (Termius alternative) with an encrypted SQLCipher vault. Managed under the
Personal Apps playbook (`../CLAUDE.md`). GroundStation tag: `nexus ssh`. Repo: PunterDigital/nexus-ssh.
Design doc: `ssh-client-spec.md` (read the relevant section before changing a feature).

## Stack

- Electron 45, main process bundled by esbuild (`src/main` → `dist/main`, CJS). The preload is
  sandboxed (`sandbox: true`): since Electron 45 its `require` loads only `electron`, and
  `Buffer` / `setImmediate` are gone, so the bundled `dist/main/preload.js` must not use them.
  `hardware-key/index.ts` uses only the async `safeStorage` calls (#4377; the sync ones are
  deprecated in 45 and removed in 46). `decryptStringAsync` reads files the old `encryptString`
  wrote, and a `shouldReEncrypt` result rewrites the file (temp file + rename). On Windows a record is
  stored only once the key in use is known to be in `Local State` (`os-key.ts`, #8864, #9028): Electron makes a new
  key at the first start, and also when Windows can't open the saved one (a password reset, a copied profile), and
  saves it ~10 s later. A key that was never saved leaves a record nobody can read. So adding a key waits for a changed
  key on disk or 15 s after the start, and hardware-key specs wait too. A new record is read back before it replaces
  the old file. `hardwareKey.status` says `unreadable` for a record this PC can't read; nothing deletes it by itself.
  When a record can't be read at the start, `old-os-keys.ts` copies the saved key to `hwkey-store/old-os-keys.json`
  before Electron overwrites it (#9142, Shay's yes): as Windows protected it, never the bare key, never in a log or in
  sync. A copy lists the records it is for (by hash) and is deleted with the last of them. Nothing reads it yet. Electron prints
  `(electron) '…' is deprecated` on the main process stderr: `hardware-key.spec.ts` fails on it.
  The WebAuthn ceremony needs a real key, so that spec hands main a fixed PRF output through
  `window.nexus.hardwareKey.*`. `window.nexus.vault.isUnlocked` has no handler: use `vault.current()`.
  `hardware-key-webauthn.spec.ts` runs the real ceremony against a CDP virtual key
  (`WebAuthn.addVirtualAuthenticator`, `hasPrf`); a virtual key can't have a PIN.
- Hardware keys on macOS (#6042): Electron runs WebAuthn itself there (Windows hands it to
  Windows Hello) and has **no PIN entry**: a key that needs its PIN gets the request cancelled
  (NotAllowedError, electron/electron#54355; the PIN-event PR #53351 was closed unmerged).
  Touch ID (`app.configureWebAuthn`) needs a team-ID-signed app, and platform passkeys don't do
  PRF. So macOS enrols touch-only (`userVerification: 'discouraged'`, non-resident;
  `src/shared/hardware-key.ts`), Shay's call. The mode is stored in the `.hwkey` record and
  every assertion repeats it: hmac-secret returns a different secret with and without UV.
  Records from before #6042 have no mode and mean `preferred`.
- Renderer: React 19 + Zustand + Tailwind 4, built by Vite (`src/renderer` → `dist/renderer`)
- `src/shared`: types and constants (incl. every IPC channel name in `IPC`)
- Renderer chunks (#2357): `App.tsx` lazy-loads the terminal (xterm + addons), SFTP browser,
  keychain, snippets and settings views with `React.lazy` inside one `Suspense`; `main.tsx` does the
  same for the design-system gallery, and `TerminalInstance` imports the WebGL addon on demand. The
  start-up chunk must stay under 400 kB: `pnpm check:bundle` (CI runs it after `pnpm build`) fails
  otherwise, so a new heavy dependency belongs in a lazy view, not in the shell.
- Native/heavy deps are esbuild externals: `ssh2`, `@journeyapps/sqlcipher`, `basic-ftp`,
  `@aws-sdk/client-s3`, `libsodium-wrappers-sumo`, `electron-updater`. Those six are the only
  `dependencies` (#5665): everything the renderer uses (React, zustand, lucide-react, xterm) and
  `uuid` (bundled into main by esbuild) are devDependencies, so electron-builder doesn't copy
  them into the asar. A new runtime dependency of **main** that stays external goes in
  `dependencies`; anything esbuild or Vite bundles goes in devDependencies.
  `electron-builder.yml` also leaves out `*.map`, `*.d.ts` and `*.md`. CI runs
  `scripts/check-asar.mjs` on each packaged app.asar (no maps, no renderer packages, the runtime
  modules present). v0.5.2: 67.4 MB / 7,625 files; now ~11 MB / ~1,950.
- Start-up (#5665): sync backends are `require`d in `createBackend()`, so `@aws-sdk/client-s3`
  (~170 ms to load) and `basic-ftp` only load when a vault syncs that way; `initSodium()` runs
  alongside window creation (callers await it themselves). A test profile prints
  `[nexus-startup] ready=…ms ready-to-show=…ms` (since main started) on stdout.
- pnpm 10 (`packageManager` pinned), Node 24

## Commands

```bash
pnpm install --frozen-lockfile
pnpm typecheck     # tsc --noEmit
pnpm lint          # 0 errors and 0 warnings (--max-warnings 0 since #2357)
pnpm test          # vitest unit tests in tests/unit
pnpm build         # the release build: no test switches. Never start it here, it opens the real profile
pnpm build:test    # the build for tests (also: package it into dist-test/)
pnpm test:e2e      # build:test, then Playwright drives the real Electron app (tests/e2e)
pnpm dev           # Vite :5173 + esbuild watch + Electron (opens devtools)
pnpm exec electron-builder --win --publish never   # local installer into dist-release/ (after pnpm build)
pnpm exec electron-builder --win --dir --publish never "-c.directories.output=dist-test"   # after build:test
```

## Architecture notes

- Every renderer→main call goes through `window.nexus.*` (`src/main/preload.ts`) → `ipcMain.handle`
  in `src/main/ipc/*-handlers.ts`. Handlers return `{ success, data | error }`; the preload `call()`
  helper unwraps it and throws on failure. Adding an IPC call = constant in `IPC` + handler + preload
  method + (if typed) `src/renderer/types.d.ts`.
- Preload listener helpers must return `() => void` cleanups (block body), or React effect typings break.
- Production renderer is served from a loopback HTTP server (WebAuthn needs a localhost origin);
  dev loads Vite on :5173. The server (#7504, `security/renderer-server.ts`, unit-tested) takes one
  port on both 127.0.0.1 and ::1 (another port if either is taken; only 127.0.0.1 without IPv6) and
  sends a header with a start-up secret; `onHeadersReceived` drops responses on our origin without it.
  `guardIpc` (`security/ipc-guard.ts`) wraps `ipcMain.handle` before any handler is registered, so
  every handler refuses callers other than our page's top frame. Don't use `ipcMain.on`: it isn't
  guarded (a unit test fails on it).
- Pasting into a terminal (#7452): every paste goes through `preparePaste` (`lib/terminal-paste.ts`),
  which removes control characters except tab and line breaks. With a line break and no bracketed
  paste, `PasteConfirmDialog` shows the text first.
- Remote names on screen go through `visibleText` (`shared/control-chars.ts`, #7460): control and
  text-direction characters show as `[U+202E]`. Downloads refuse both; Copy path refuses control
  characters. Drags between the panes carry only a random id, the paths stay in the SFTP store (#7466).
- Host keys (TOFU): `src/main/ssh/host-key.ts`. Every interactive connection (terminal, SFTP tabs,
  which open their own `ssh:connect`, and the host form's Test Connection) passes
  `createHostVerifier(host, port).hostVerifier` to ssh2. It must use ssh2's **callback** form
  `(key, verify)`: ssh2 passes a verifier's *return value* to `verify()`, so returning a Promise
  accepts every key (the bug fixed in #2553). Unknown/changed keys go to the renderer via
  `ssh:host-key-prompt` → `HostKeyPromptHost` (portal, above other dialogs) → `ssh:host-key-response`.
  The ssh2 `readyTimeout` (`HANDSHAKE_TIMEOUT_MS`, 60 s) includes the time the prompt is open.
  "Always Accept" keeps one key per server (`replaceKnownHost`, #7491); a changed key shows the saved
  fingerprint next to the new one. Saved keys are listed in Settings → General (`SavedServerKeys`).
  `tests/fixtures/memory-vault.ts` runs `crud.ts` on the real tables without SQLCipher.
- Vault sync over SFTP (`src/main/sync/backends/sftp.ts`) checks host keys too, but background
  syncs can't prompt: they use `createPinnedHostVerifier` (known_hosts only; unknown/changed key →
  clear error). Only the sync settings' Test Connection (`connect(config, { interactive: true })`)
  shows the prompt, and "Always Accept" there pins the key for later syncs.
- Sync locations: the engine passes bare file names (`<vault>.db`, `.salt`); each backend puts
  them in its folder: SFTP/FTP Remote Path (`backends/remote-dir.ts`, created on first upload),
  S3 Prefix, filesystem directory. Before v0.1.5 SFTP/FTP ignored Remote Path, so their reads
  fall back to the bare name in the login directory while the folder is empty (#2582).
- Pulls are checked (#5611, `sync/pull-check.ts`, unit-tested with a fake vault in
  `sync-pull-check.test.ts`; real SQLCipher in `tests/e2e/sync-pull.spec.ts`): the download must
  open read-only with the open vault's password (`vaultEngine.inspectFile`), be the same vault
  (`app_meta.created_at`, unless this one never synced: the second-device flow) and not be older
  (`app_meta.sync_generation`, which every upload bumps). Then the local files are
  copied to `.bak`, the download is renamed over them, and the `.bak` goes back if it won't open.
  This device's own sync settings, history, events and the marks of the sync are written into the
  download before the swap (`vaultEngine.prepareFile`, #9073): never add a step after it, a lock or a
  crash would skip it (`tests/unit/sync-device-state.test.ts`, real engine on plain SQLite).
  A pull needs the vault unlocked with a password (hardware-key-only vaults can't pull, as before).
  The `.salt` is optional everywhere in sync (#5885): a hardware-key passwordless vault
  (`createWithKey`) has none, so push uploads it only if it exists, a pull from such a vault
  stops before downloading with `NO_PASSWORD_PULL` (plain words, no path), the remote salt is
  downloaded only if listed, and `verifyAndSwap` backs up / swaps / restores only the salts that
  exist. A stale remote `.salt` from an earlier push is never pulled into a salt-less vault.
  `tests/e2e/sync-saltless-vault.spec.ts` pushes a passwordless vault over FTP and SFTP (the page
  answers the host-key prompt with `respondHostKey`, since the lock screen has no prompt host).
  Vault rename/delete (`vault/manage.ts`) move/trash the `.db.bak` / `.db.salt.bak` too.
- The folder backend (#7511) writes each upload to a new `.nexus-sync-<random>.tmp` and renames it over
  the target.
- Who changed what (#7510, `sync/sync-record.ts`, pure, unit-tested): every upload gets a mark (random
  id, generation, content digest, file hash), kept in `app_meta.sync_record`: `base` is the last sync
  both sides have, `sent` the uploads since that nobody confirmed. The uploaded file carries its own
  mark, so a device knows its own uploads after a restart and sees when another one built on them.
  `compare()` gives the state of the synced copy and whether this vault changed; `decide()` turns that
  and the conflict setting into push / pull / ask / keep / nothing. Manual `push`/`pull` can come back
  with `{ outcome: 'question' }` (a copy under a password changed on another device too: its new password is
  typed in the dialog and only used for that sync, #7449); the window shows `SyncQuestionDialog` and repeats the call with the
  answer, which only counts for the same two versions (`token`). "This vault changed" is a digest of the
  user's tables and the salt (`vault/content-digest.ts`), not the file: a new table with user data must
  be added there, and a column the app writes by itself goes in `IGNORED_COLUMNS`.
  After a lock there is no key to look inside the synced copy: the copy only goes over one whose hash
  this vault knows, otherwise `LOCK_PUSH_CONFLICT`.
- Syncs by themselves (#7444, `sync/schedule.ts`): the timer follows the saved settings and the open
  vault; after an unlock one `launch` sync only brings changes in. The last 20 events are in
  `app_meta.sync_history` (those of a sync that ended after the lock follow at the next unlock). A pull
  keeps this device's own `sync_state` and history.
- FTP sync: `BackendConfig.ftpTls` = explicit FTPS, certificate checked by Node's TLS (a
  self-signed one is refused). A newly chosen FTP backend starts with it on; `false` is plain FTP,
  confirmed by the user. Configs saved before #5611 have no value: `shared/sync-safety.ts` (#7492)
  makes the backend refuse before it sends anything, and `SyncSafetyNotice` (a bar under the
  header, not in Settings) says sync is paused. The same for S3 with an http endpoint on another
  computer, until `allowHttp` is set. The FTP test
  fixture records command verbs and can refuse or fake `AUTH TLS` (`authTls`).
- `addNotification(type, message)` (ui-store) shows a toast via `ToastHost` (portal, z-[150]:
  above dialogs, below the host-key prompt), auto-removed after 5 s. Errors are `role="alert"`,
  the rest `role="status"`, so E2E asserts them with `getByRole('alert' | 'status')`.
- App updates (`src/main/updater`, #2356): `core.ts` holds the logic (no Electron imports, unit-tested),
  `index.ts` the wiring. Modes: Windows installs (electron-updater reads `latest.yml` from GitHub
  Releases, downloads in the background, `autoInstallOnAppQuit = false`, "Restart to update" in
  `UpdateBanner` calls `quitAndInstall(true, true)`); macOS only notifies (GitHub API version check,
  "Download" opens the downloads page, since unsigned apps can't self-update); dev and test profiles
  are off. First check 5 s after launch, then every 6 h; app setting `checkForUpdates` (default on).
  "Install updates automatically" (#4681, app setting `installUpdatesAutomatically`, default off,
  Windows `install` mode only): `Updater.installOnQuit` runs the installer from the app's `quit` event
  (main follows the setting via `onAppSettingChanged`). electron-updater's own `autoInstallOnAppQuit`
  stays off: it only works when it was on as the download finished, and it skips our check. And the `downloaded` status carries `autoInstall` so the card says
  "will install when you quit" + "Restart now". Nexus never restarts itself for an update.
  Never quit a test build that has downloaded an update with this on: the quit runs the real
  installer over Shay's install.
  electron-updater is an esbuild external loaded with a lazy `require`: a dynamic `import()` of it
  returns an undefined `autoUpdater` in the packaged app.
- Signed updates (#7473): `updater/signature.ts` holds our Ed25519 public key. A downloaded update only
  becomes `downloaded` (installable) after `Nexus-Setup-<v>.exe.sig` from the release matches the version
  and the file's hash. The private key is in Infisical KMS and never leaves it.
  Release: merge the bump and push the tag. The Release workflow builds and signs Windows and macOS apart
  (GitHub's identity token → Infisical, only from the `release` environment, only on `v*` tags, which only
  admins can create): Windows publishes 4 files at once, macOS adds 7 when GitHub has a free Mac.
  `release-retry.yml` reruns a Mac build that got no machine every hour, for 3 days; or use
  `scripts/release-mac.sh build` + `publish` on a Mac. Until then the Mac app doesn't mention the new
  version and the downloads page keeps the previous `.dmg`. The Mac app never downloads an update
  itself, so nothing checks the `.dmg.sig` files yet; they don't replace Apple's Developer ID either.
  A release published without the signature can't be installed by the app. Changing or rotating the
  key locks out every installed app until a manual download: ship the new public key first, signed with the old key.
- **Design system (#2364): new UI MUST use it.** Read `docs/design-system.md` before building UI.
  Tokens in `src/renderer/styles/tokens.css` (Tailwind 4 `@theme`: `bg-surface-raised`,
  `text-fg-muted`, `border-line-strong`, `text-body`, `shadow-popover`, …; spacing is Tailwind's
  4 px scale). Primitives in `src/renderer/components/ui` (Button, IconButton, Field, Input,
  PasswordInput, Textarea, Select, Switch, Checkbox, RadioGroup, Card, Dialog, Tabs, Toolbar, Menu,
  EmptyState). Themes change colours only: they set
  the raw `--color-*` palette in `applyTheme()`, which also computes `--color-accent-fg` /
  `--color-danger-fg` for readable text on fills. ESLint bans hex, arbitrary values and inline
  styles in `components/ui/**`; add redesigned screen folders to that block. Gallery: URL hash
  `#design-system` (`main.tsx`), driven by `tests/e2e/design-system.spec.ts`.
- App shell (#2365): `components/shell` (AppHeader + SessionTabs, Sidebar, StatusBar, `layout.ts`
  rules). Views are switched from the sidebar nav (`<nav aria-label="Main">`); the header holds
  only session tabs (`role="tab"` in the "Open sessions" tablist; close buttons are "Close <label>"),
  Lock and Settings. Sidebar width/collapsed persist in app settings. The global `.input` class sets
  `width: 100%` (unlayered, so it beats `w-*`): size inputs with a wrapper. One terminal tab per
  host (`connectSession` reuses an open one that went to the host's current address,
  `lib/host-address.ts`, #7496), so E2E needing N tabs creates N hosts. A session keeps the address it
  connected with (`ssh.connect` / `reconnect` return it): use that, not the host's, for anything about it.
- Locking (#7432, #7436, #7438, #7447). Every lock goes through `vaultEngine.requestLock()`, which counts:
  code that closes and reopens the vault itself (sync pull, password change) or is still opening it
  compares `lockRequests()` and leaves the vault locked if it moved. Use `lock()` only for such an own reopen.
  - **System lock** (idle, sleep, screen lock; also window closed, page reloaded, renderer gone:
    `securityManager.lockWithPage`): `lockVault()` always runs every step, whatever state the vault is in:
    lock, close all sessions, tell every window.
  - A connection that is still opening when the vault locks is closed when it finishes (#8331, `ssh-handlers.ts`).
  - The two timeouts and their ranges are in `src/shared/security-timeouts.ts` (#7459); 0 is "Never", and the
    settings handler refuses anything else outside the range.
  - **Lock button** (`security/lock-by-user.ts`): the sessions keep running but `security/session-guard.ts` refuses
    every `ssh:*` / `sftp:*` session call until a vault with the same key is open. Another vault closes them.
    Register new session calls with `handleSessionCall`, not `ipcMain.handle`. After every unlock the window compares
    `vault.sessionEpoch()` and drops tabs whose sessions main closed (`lib/session-epoch.ts`).
  - **Sync on lock**: the encrypted file is copied to a temp folder, the vault is locked, and the copy is
    uploaded in the background with its own backend (`syncEngine.startLockPush`); later pushes and pulls wait
    for it. SFTP gets the known hosts read before the lock. A failure shows through `LockSyncNotice` (ToastHost):
    without details on the lock screen, with them once unlocked. SFTP and S3 fail after 30 s of silence.
  - Released builds have no Reload or developer tools (`app-menu.ts`, `devTools: !app.isPackaged`).
  E2E: `lock-sessions.spec.ts`.
- Master password change (#7449): Settings → General → Security (`vault/ChangePasswordDialog.tsx`).
  `security/change-password.ts` is the order of things, `vault/password-change.ts` the files: a copy
  (`<db>.new`) is rekeyed and checked, the old pair is kept as `.old`, then the copy and its salt are
  renamed into place. Never rekey the open file: the salt is a second file, and the two belong
  together. At unlock `finishPasswordChange` finds the salt that fits the typed password, and
  `settlePasswordChange` deletes the `.old` pair and this vault's `.bak` pair, only after the vault
  opened. File names are fixed, never matched by pattern; `.salt.old` goes last, it marks what is left to
  do. A hardware key is touched *before* anything changes, or its record goes. Write a salt by rename only.
  Tests stop and fail it at every file step (`tests/unit/change-password.test.ts`, plain SQLite that
  remembers its key: `tests/fixtures/plain-sqlcipher.ts`); a new step is covered by itself.
- Lock screen (#2366): `LockScreen` + `CreateVaultDialog` share `vault/LockLayout.tsx` (backdrop that
  scrolls when the window is short, card, logo, error). `Button` defaults to `secondary`: pass
  `variant="primary"` for the main action.
- Hardware key next to a master password (#9104): Settings → General → Security (`vault/HardwareKeyControls.tsx`).
  Removing asks for the master password, because that has to open the vault from then on. A vault without a `.salt`
  opens with its key only: no second key, and no removing. Whether there is a password is read from the `.salt`,
  not from the record.
- PIN unlock (#2653): Settings → General → Security → "PIN unlock" (`PinUnlockControls` +
  `PinSetupDialog`) for the open vault. Main (`src/main/vault/pin-unlock.ts`, no Electron imports,
  unit-tested; `ipc/pin-handlers.ts`) wraps the vault key *and* the master password (so a sync pull
  can still reopen the vault) with an Argon2id PIN key, **in memory only**: a restart forgets every
  PIN. Wrong PINs are counted in main; the 5th (`PIN_MAX_ATTEMPTS`) drops the PIN.
  Tries for one vault queue up and are counted before the key derivation (#7442), so the limit
  also holds for tries sent together. The lock screen
  opens on PIN when `pin:status` says enabled; "Use another method" / a lockout shows the method
  picker (PIN, Master Password unless passwordless, Hardware Key if registered). Changing the
  password, deleting the vault or a key that no longer opens the file clears the PIN; rename keeps it.
- Hosts view + forms (#2366 part 2): `ConnectionsView` (grid uses the `grid-cols-cards` utility in
  tokens.css; the list is an `@container`), each host is a button (click connects, right-click
  edits) plus a "More actions for <label>" `Menu`. `HostForm` / `GroupForm` are `ui/Dialog` forms
  that mount only while open, validate on submit (errors under the field) and save host tags.
  The one inline style is `ColourMark` (a host colour is user data). `VaultTree`, `TreeNode`,
  `TagManager` and `IdentityForm` are not imported anywhere (only re-exported) and were left as is.
  Deleting a host (#3098): "Delete host…" in the card menu and "Delete…" in the Edit host footer
  (`HostForm` `onDelete`) both open `vault/DeleteHostDialog`, which closes the host's open
  terminal/SFTP tabs (`lib/host-tabs.ts` `tabsForHost`, unit-tested; `removeTab` disconnects them)
  before `deleteHost`. E2E `host-delete.spec.ts` (uses the test SSH server for the connected case;
  xterm renders with WebGL there, so it waits on the server's connection count, not `.xterm-rows`).
- Settings, sync, keychain (#2367 part 1): `SettingsPanel` has a vertical section nav
  (`<nav aria-label="Settings sections">`, buttons with `aria-current`), `SettingRow`s in titled
  Cards, and stacks controls under labels in narrow containers (`@container`). The theme picker is a
  `radiogroup` of `ThemeCard` radios (roving tabindex); its preview sets the theme's palette as
  `--preview-*` custom properties (the one inline style: theme colours are data).
  `SyncSettingsView` auto-saves the schedule 400 ms after an edit; Push/Pull/unmount flush a pending
  save first. The connection fields are a draft (#7499): only "Save connection" or a successful Test
  Connection stores them, `sync:configure` never connects, Push/Pull are off while the draft is
  unsaved, and `lib/sync-connection.ts` decides what `ConfirmConnectionDialog` asks first.
  New master passwords (#7487) must be 6+ characters, rated Strong and not common:
  `shared/password-strength.ts`, checked in the form and in main (create, change). Unlock never
  checks; a weak one gets a toast. E2E passwords need a Strong rating too.
  Keychain: `KeychainView` list + per-key Menu, delete via a Dialog.
- SFTP (#2367 part 2): `SFTPBrowser` splits two `FilePane`s with a keyboard-operable separator ("Resize
  file panes"); the split is the `--sftp-split` custom property set through a ref (no style prop).
  Each pane is an `@container` `<section>` ("Local files" / "Remote files") with a `Toolbar` and a
  multi-select `listbox` of `option`s (one Tab stop; Enter opens, Backspace goes up, F2 renames,
  Delete deletes, Shift+F10 opens the row menu, which reuses `vault/ContextMenu`). Columns hide as a
  pane narrows. Each pane loads its own first folder when the session changes. The store's `error` is
  shared by both panes, so `FilePane` reads it right after its own navigation. `BreadcrumbPath`
  scrolls its clipped nav to the end, so a long path loses its start, not the current folder.
  Transfers use a native `<progress>` with the `progress-bar` utility (tokens.css; bar = text colour:
  Chromium ignores `accent-color` on progress). Remote delete passes `isDirectory` (folders are
  deleted recursively by main). The test SSH server acknowledges SETSTAT without applying it.
  Downloads (#5610): the renderer sends a **folder**, never a local file path. Main builds the name
  from the remote path (`sftp/local-name.ts`, unit-tested: refuses `\ / :`, control characters,
  `.`/`..`, trailing dot/space, Windows device names; `resolveInside` checks containment), since a
  hostile server picks the names it lists. A taken name answers `{ status: 'exists' }` and the
  renderer asks (`DownloadConflictDialog`: Overwrite / Keep both / Skip). Main writes to its own
  `.nexus-download-<id>.part` and renames it over the target at the end, so a cancel only ever
  deletes that temp file. The test server's `virtualFiles` lists names a disk can't hold
  (`tests/e2e/sftp-download-names.spec.ts`).
  Big folders (#5667): the listbox renders only the rows in view (`lib/virtual-rows.ts`, fixed
  28 px rows + 8 overscan, unit-tested); the rows that aren't rendered are padding set through
  `listRef` (no style prop). `focusRow` scrolls a row into view and focuses it once rendered
  (`pendingRowFocus`); when the focused row is scrolled out, the listbox itself is the Tab stop
  and hands focus back. Options carry `aria-setsize`/`aria-posinset`. So E2E can't find a row
  that is scrolled away: scroll the pane (the listbox's parent) or use the keyboard first.
  Selection checks use a `Set`. Local listings (`src/main/fs/local-list.ts`, unit-tested) lstat
  64 entries at a time, and the Windows drive list stats every letter at once with a 1.5 s
  timeout. The test SSH server answers READDIR in batches of 100 (one NAME packet with 10,000
  entries never arrived). `tests/e2e/sftp-big-folder.spec.ts` uses 10,000-file folders.
  Transfers are pipelined (#5659, `copyPipelined` in `sftp/index.ts`): 64 positional
  `sftp.read`/`sftp.write` requests of 32 KB in flight, not ssh2's streams (one request at a
  time: 0.67 MB/s at 20 ms per request, now ~28 MB/s). Pause stops new requests (the sent ones
  still land, so tests wait for the size to settle), cancel stops them and fails once they're
  back. Progress goes to the renderer at most every 100 ms (`PROGRESS_INTERVAL_MS`) plus each
  status change. Transfer tests need big files and slow servers (16 MB at 150 ms in
  `sftp-transfer.test.ts`, 32 MB at 250 ms per write in `sftp-transfer.spec.ts`) to last long
  enough to pause.
- Snippets (#2367 part 2): `components/snippets` (`SnippetsPanel`, `SnippetForm`, `SnippetExecuteDialog`,
  `variables.ts` + unit tests, `useSnippetTarget`). One run dialog for the panel and the sidebar's
  "Run Snippet": built-ins ({{hostname}}, {{username}}, {{port}}) are filled from the session, every
  variable needs a value, substitution is one pass, and it only runs into a connected terminal tab.
  "Run on connect" (#2673): `terminal-store.connectSession` types those snippets once `ssh.connect`
  resolves (the shell is open), in name order, built-ins filled (`lib/snippet-auto-run.ts`, unit-tested);
  any that need a typed value are skipped and named in one warning toast. Not for SFTP tabs; a reused
  open tab doesn't rerun them, a new connection does.
- Terminal settings (#2662): `lib/terminal-options.ts` turns the vault's Settings → Terminal values
  into xterm options (validated, clamped). A module cache holds the current values: `useTerminalPrefsCache`
  (App) loads it on unlock and follows `settings:changed`, `terminal-store.reset()` clears it.
  `TerminalInstance` builds xterm from the cache (WebGL only if `gpuAcceleration`: applies to new
  sessions) and updates open terminals in place. Since #5663 `TerminalView` stays mounted
  (`hidden`, every instance inactive, no overlay or reconnect dialog) while another view shows,
  once a terminal tab exists (`App.tsx` `MainContent`), so a view switch rebuilds nothing. A
  remount (React Strict Mode, a reload) still replays main's buffer (`markReady` →
  `scrollbackBuffer`), which is a `Scrollback` (`ssh/scrollback.ts`, unit-tested): the newest
  2 Mi characters, trimmed at a line start. PTY output is decoded with one `StringDecoder` per
  stream, so a UTF-8 character split across packets stays whole. Resizes go through
  `lib/resize-sender.ts` (at most one `ssh:resize` per 100 ms while dragging, unit-tested); a
  hidden terminal (0 × 0 container) doesn't fit. The test shell has `flood <MB>` and `utf8split`
  (`tests/e2e/terminal-scrollback.spec.ts`).
  Main's settings `DEFAULTS` must list every vault setting: `getAll` returns only those keys
  (cursor style/blink were missing until #2662).
- WebGL glyph font (#5004): @xterm/addon-webgl 0.19 (and the 0.20 betas) sets its glyph-atlas
  font as `` `${italic} ${weight} ${size}px ${family}` ``, which starts with a space when not
  italic. Electron 45's Chromium refuses a canvas font with leading whitespace and keeps
  `10px sans-serif`, so v0.5.0 drew 10 px glyphs in full-size cells. `lib/canvas-font-fix.ts`
  (`installCanvasFontFix()`, called before the addon loads) makes the 2D-context `font` setter
  trim. After an xterm bump, grep the addon for `_tmpCtx.font=` / `_getFont` and drop the shim
  once the space is gone. `tests/e2e/terminal-webgl.spec.ts` records every canvas font set
  (init script) and fails on any that didn't take the requested size; the DOM-renderer specs
  can't see this.
- Lost connections (#4322): main (`src/main/ssh/index.ts`) reports a session that ends **on its own**
  once, as `ssh:close` with an `SSHCloseInfo`: `exit` when the shell sent an exit status (typed
  `exit`), `dropped` otherwise (`ssh/session-close.ts`, unit-tested). A user close (tab closed,
  lock, vault switch: `disconnect`/`destroyAll`) sends nothing. Main writes the "Connection closed /
  lost / Reconnected" lines into the output itself and keeps a closed session's scrollback
  (`retained`) until the tab closes, so a remount still replays it. App mounts one `useSSHClose`
  → `terminal-store.handleSessionClosed`; a dropped **terminal** tab gets a `ReconnectLoop`
  (`lib/reconnect.ts`, 1 s / 2 s / 4 s, unit-tested) that calls `ssh:reconnect`, which connects again
  under the **same session id** (host taken from main's record, last PTY size reused), so the xterm
  and tab stay. `ReconnectDialog` shows the active tab's loop; closing it stops retrying. SFTP tabs and
  "Run on connect" snippets don't reconnect / rerun. The test SSH server has `dropConnections()`,
  `refuseLogins()` and an `exit` command (`tests/e2e/reconnect.spec.ts`).
- External links (#2664): `window.nexus.shell.openExternal(url)` → `shell:open-external`, which opens only
  https URLs under `REPOSITORY_URL` / `DOWNLOADS_PAGE_URL` (`src/main/shell/external-links.ts`, unit-tested).
  Add a URL to that allow-list rather than a new open-anything call. The window itself never navigates.
- Secrets go to the clipboard through `window.nexus.clipboard.copySecure` (main clears it after the
  "Clipboard clear timeout"), never `navigator.clipboard`: private keys since #2663. E2E can swap main's
  `clipboard.write`/`writeText`/`readText` for an in-memory fake via `app.evaluate` (`keychain.spec.ts`),
  which keeps the shared OS clipboard out of it. The secret is written in one step with marks that
  keep it out of clipboard history (`security/secret-clipboard.ts`, #7453).
- What the window can't decide alone (#7465): a download replaces a file only after main's own question
  (`fs/replace-guard.ts`: once per folder, not in folders from the folder dialog, never a hidden file
  directly in the home folder). `settings:set` takes known keys with valid values only
  (`ipc/settings-rules.ts`: add a new setting there), and `defaultVaultPath` only from the folder
  dialog. Show a folder with `shell.showItemInFolder`, never `openPath`, which can start an app.
- Security events (#7484): `recordSecurityEvent(kind)` (`security/events.ts`) adds the time and a kind from
  `shared/security-events.ts` to the vault's `security_events` table: never a name or a secret. Record
  unlocks in the IPC handlers, not in `onUnlocked`, which also fires after a sync or a password change.
  The list stays on its device: a pull keeps it, and it isn't a change for sync. Failed unlocks are
  counted in `failed-unlocks.json` until the next unlock.
- Hardening (#5612): the renderer gets only `clipboard-read` / `clipboard-sanitized-write`
  (`security/paths.ts`, `setPermissionRequestHandler` + `setPermissionCheckHandler`); no IPC hands
  decrypted host credentials to the renderer (`hosts:resolve-credentials` is gone). A key
  import from a file accepts only a path main's own picker returned (`fs/picked-files.ts`, one
  use, 10 min). A copied secret is cleared at once on any lock and before quit
  (`clearCopiedSecretNow`; the first quit waits for it). `NEXUS_DISABLE_IDLE_LOCK` works only
  with `NEXUS_USER_DATA_DIR` (`idleLockDisabled`). Keyboard-interactive answers only a single
  hidden "password" prompt (`ssh/keyboard-interactive.ts`); other prompts get empty answers.
- One login per host (#7505): `hosts.auth_method` (password, identity or key) decides, through
  `shared/login-method.ts` (the form and main) and `vault/credentials.ts` `resolveLogin` (saved hosts
  and Test Connection). Only that login is sent; a group's default identity counts for "identity"
  only. Empty on hosts saved before: then it goes by what the host has filled in.
- Saved passwords stay in main (#7488): `Host` / `Identity` carry `has_password`, `StoredHost` /
  `StoredIdentity` (main only) the password, and `forWindow` in `crud-handlers.ts` strips it from every
  answer. `savedPassword(owner, id)` returns one, for the Show button (`lib/use-saved-password.ts`).
  When saving, `password` left out keeps it and `null` removes it. SSH keys are the keychain's.
- `ssh/connect-config.ts` sets up every SSH connection (#7500): ssh2's defaults without the SHA-1 host
  key signatures and MACs, unless the host's `allow_old_algorithms` is on. Sync has no such switch.
  `startTestServer({ oldAlgorithms })` is an old server.
- New columns go in `schema.ts` **and** `vault/migrations.ts`, allow NULL, and NULL means "as before":
  older versions open the same synced vault, and the sync digest leaves NULL columns out.
  Keys are generated and their public keys derived with ssh2 in-process
  (`generateKeyPairPem`, retries the #5417 short ed25519 key), so no passphrase goes on a
  command line; the PPK fallbacks call `puttygen` / `ssh-keygen` by absolute path
  (`findKeyTool`). Fuses are flipped in `scripts/after-pack.js` before the macOS ad-hoc sign
  (RunAsNode and NODE_OPTIONS off, asar integrity + only-load-from-asar on; the `--inspect`
  switches are on in a test build only, because Playwright attaches through them). With RunAsNode off,
  `ELECTRON_RUN_AS_NODE=1 Nexus.exe` starts the **real app on the real profile**: never test a
  fuse that way, use a test profile. `tests/unit/sftp-transfer.test.ts` opens its own SFTP
  channel (`openTestSftp`): the unused `openSFTPDirect` (no host-key check) was removed.
- `sr-only` is `position: absolute`: give its parent `relative`, or inside a scroll container it
  escapes to the nearest positioned ancestor outside and makes the whole page scroll (#2367).
- Icons (#2374): Lucide only (`lucide-react`), always through `<Icon icon={Terminal} size={14} />`
  (`components/common/Icon.tsx`: default 14 px, stroke 2, `aria-hidden`). No hand-drawn `<svg>` icons
  and no emoji as icons. A brand logo Lucide doesn't ship (the GitHub mark) stays an `<svg data-logo>`.
  `tests/unit/icons.test.ts` fails on any of these. The emoji a user types as a group icon is data,
  not an app icon, and stays.
- Vault management (#2646): each vault picker row has a "More actions for <name>" Menu (Rename…,
  Show in Folder, Delete…; `vault/VaultPickerDialogs.tsx`). Single-vault unlock screens reach the
  picker via "Manage vaults". Main-side logic is `src/main/vault/manage.ts` (no Electron imports,
  unit-tested): only `.db` files directly in the picker's folder, never the open vault. A vault's
  files are `<name>.db`, `<name>.db.salt`, SQLite `-journal/-wal/-shm`, plus the hardware-key
  record in `hwkey-store/`: rename moves them all, delete sends
  them all to the OS trash (`shell.trashItem`).
  Hardware-key records (#5902, `hardware-key/record-names.ts`, no Electron imports): named
  `<name>.<12 hex of sha256(folder)>.hwkey` (folder lower-cased on Windows/macOS), so same-named
  vaults in different folders each keep theirs. Lookup (`hardwareKeyManager.findRecord`): own
  record, then v0.6.0's `<name>.hwkey`, then the one path-named record for that name from another
  folder (a moved vault folder; with two there is no telling, so neither). After an unlock
  (`settleAfterUnlock`) a record found under another name is copied to the own name and kept;
  once the own record unlocks, `<name>.hwkey` is deleted if it holds the same data. The migration
  never deletes another folder's record (a copy of the vault may be there). Rename and delete touch only
  the vault's own files: `<name>.hwkey` stays for another vault of that name, and a renamed vault that unlocked with
  a shared record gets its own copy (#9140).
  Removing a key (Settings, or a password change without a touch) deletes only the vault's own record and leaves
  `<own name>.own-only`, so the vault no longer finds a shared one (#9105). A new vault with a master password gets
  that file too (#9141). It holds the first 16 bytes of the `.db` (SQLCipher's salt) and counts for that file only, and
  not without a `.salt`: then a record is the only way in. A vault from before has no such file and can't be told from
  a moved one, so a shared record is still offered there, with a note (`status().shared`).
  `tests/e2e/hardware-key-records.spec.ts` covers two same-named vaults and the migration on a
  copied profile. Test profiles can set `NEXUS_TRASH_DIR` to move them
  into a folder instead of the real Recycle Bin. Sync settings live inside the `.db`.
- Vault = SQLCipher DB + `.salt` file under `userData/vaults`. Keys: Argon2id (libsodium) →
  XSalsa20-Poly1305 key wrapping (`src/main/kdf`). Optional PIN and hardware-key (WebAuthn PRF) unlock.
  Argon2id runs in a `worker_threads` Worker (#5661, `kdf/kdf-worker.ts`, a second esbuild entry
  → `dist/main/kdf/kdf-worker.js`; vitest runs the `.ts` source, so the worker uses only `require`
  and no import/export): `deriveKey`/`derivePinKey` are async, byte-identical to libsodium's
  `crypto_pwhash` (fixed vector in `kdf.test.ts`). Electron's Node has no `crypto.argon2`
  (BoringSSL: `ERR_CRYPTO_ARGON2_NOT_SUPPORTED`). The worker stops after 15 s idle (it holds the
  256 MiB buffer). The vault remembers the salt its key came from (`keySalt`): `inspectFile` of a
  pulled copy with the same salt and the swap's reopen (`lockKeepingKey` → `unlock(…, held)`)
  reuse the key instead of deriving again.
  Sync ticks (#5661): the engine keeps the remote `.db` listing it last looked at (`lastRemote`; size +
  mtime, ETag when both have one, `sameRemoteFile`), so a tick with nothing to do downloads nothing.
  Before it replaces anything it downloads the file. `syncEngine.downloads` counts those for tests.

## Testing

- **Test builds** (#7478): only `pnpm build:test` contains the `NEXUS_` switches below (`src/main/test-hooks.ts`, the one
  file that reads them) and, once packaged, the debug option. `scripts/after-pack.js` sees in `dist/` which build it is.
  `tests/e2e/global-setup.ts` refuses a release build before anything starts. `scripts/check-release-build.mjs`
  checks a packaged release without starting it; CI, the Release workflow and `release-mac.sh` run it.
- **E2E env hooks**: `NEXUS_USE_BUILT_RENDERER=1` loads `dist/renderer`
  instead of Vite; `NEXUS_USER_DATA_DIR=<dir>` isolates the profile; `NEXUS_DISABLE_IDLE_LOCK=1` turns
  off idle auto-lock polling (on an unattended machine OS idle time is already past 15 min, so the
  vault would lock ~30s in). Never run E2E against the real profile — it holds Shay's vaults.
- **E2E never takes focus** (#4616): Shay uses (or games on) the PC while runs test this app. With
  `NEXUS_USER_DATA_DIR` set, the window opens with `showInactive()`, `skipTaskbar`, no
  `backgroundThrottling`, and the occluded-window/renderer backgrounding switches off. Specs must not
  call `bringToFront()` or `BrowserWindow.focus()`; DOM `locator.focus()` is fine. Check a full run
  with a foreground-window logger (`GetForegroundWindow` poll, see the playbook) after touching
  window creation.
- **Tests never touch the real macOS keychain** (Dec 24): a test profile runs with `use-mock-keychain`
  (`src/main/index.ts`). Without it every new ad-hoc signed build made macOS ask for the login password for
  "nexus-ssh Safe Storage" (the installed app's entry), once per test copy, and the stacked windows got stuck.
- **Update checks in tests:** a `NEXUS_USER_DATA_DIR` profile never checks for updates, so E2E of the
  packaged app never reaches GitHub. `NEXUS_UPDATE_TEST_URL=<url>` turns on notify mode against a
  local fake of the GitHub "latest release" JSON (`tests/e2e/updater.spec.ts`).
  `NEXUS_UPDATE_IN_TEST_PROFILE=1` lets a packaged build with a test profile run the real updater:
  package with `-c.extraMetadata.version=<older>` and it downloads the current release into
  `%LOCALAPPDATA%/nexus-ssh-updater` (delete it afterwards; never click "Restart to update", it
  would install over the real app). `NEXUS_DISABLE_UPDATES=1` turns everything off.
- Switching vaults (#2363): sidebar vault menu → `requestVaultSwitch()` (ui-store) → `SwitchVaultHost`
  (confirms if tabs are open) → `vault:switch` (sync-on-lock push, lock, close SSH + SFTP sessions)
  → stores reset → `showVaultPicker()`, so the lock screen opens on the picker even with one vault.
  The header Lock button (`vault:lock`) keeps sessions open; only the switch and the idle/OS lock
  close them. No command palette exists yet (`commandPaletteOpen` in ui-store is unused).
- macOS window buttons (#6149): `titleBarStyle: 'hiddenInset'` draws them over `AppHeader`. The room for them
  is CSS on `<html class="platform-darwin window-full-screen">` (set in `preload.ts`), and has to match
  `trafficLightPosition` in `main/index.ts`. The header is also the window's drag area there: anything new that is
  clickable in it, or opens over it, needs `-webkit-app-region: no-drag` (globals.css), or macOS swallows
  the click. Playwright's clicks skip the OS, so E2E can't catch that: `tests/e2e/mac-window-buttons.spec.ts` checks the computed
  style. It emits `enter-full-screen` instead of really going full screen, which would take over Shay's display.
- Locking: `securityManager.lockVault()` (main) closes the vault, drops SSH + SFTP sessions and sends
  `security:vault-locked`; the renderer's `useVaultLocked` (App.tsx) resets the vault/terminal/SFTP
  stores and shows the lock screen. E2E triggers it with `app.evaluate(({ powerMonitor }) =>
  powerMonitor.emit('lock-screen'))` (`tests/e2e/auto-lock.spec.ts`).
- Specs delete their folders with `removeDirs` (`tests/fixtures/temp-dirs.ts`, #8865), which retries.
- The smoke test creates a vault, restarts, and unlocks it. Extend `tests/e2e` for new UI flows;
  prefer `getByRole` / `getByPlaceholder` selectors.
- SSH/SFTP features need a server: use `tests/fixtures/ssh-server.ts` (`startTestServer`), a throwaway
  `ssh2` server on 127.0.0.1 with password auth, an echo shell and an SFTP subsystem backed by a temp
  dir. `writeDelayMs`/`readDelayMs` slow transfers down enough to pause them. Never hit real hosts.
  Make test ed25519 keys with its `generateEd25519KeyPair()`, never ssh2's
  `utils.generateKeyPairSync('ed25519')` directly: ssh2 1.17 strips the public key's leading zero
  bytes, so 1 key in 256 comes out 31 bytes and `parseKey` refuses it ("Malformed OpenSSH private
  key", the CI flake fixed in #5417). The helper draws again until the key parses.
  It works from vitest (`tests/unit/sftp-transfer.test.ts`, mocks `electron`) and Playwright
  (`tests/e2e/sftp-transfer.spec.ts`, drives host creation → SFTP → upload through the UI).
- Sync backends: `tests/unit/sync-backends.test.ts` round-trips the FTP and S3 backends through the
  real `basic-ftp` / `@aws-sdk/client-s3` clients against `tests/fixtures/ftp-server.ts` (passive-mode
  FTP, one user) and `tests/fixtures/s3-server.ts` (in-memory path-style S3, decodes aws-chunked
  uploads). Run it after bumping either library.

## Native module

`@journeyapps/sqlcipher` is N-API (`napi-v6`): the prebuilt binary works in Electron without a
rebuild. `scripts/postinstall.js` only falls back to `electron-rebuild` if no prebuilt binary exists.
`electron-builder` never rebuilds native modules (`npmRebuild: false`; its node-gyp breaks on current
runners). Prebuilt binaries live in per-arch folders (`lib/binding/napi-v6-<platform>-<arch>`), so the
macOS CI job also downloads the darwin-x64 binary and both Mac builds load the right one at runtime.
sqlcipher 5.3.1 still asks for `@mapbox/node-pre-gyp` 1.x (tar 6, old brace-expansion: critical/high
advisories); `pnpm-workspace.yaml` overrides it to 2.x, which keeps the same `find()` / `install` CLI.
tar is pinned to one 8.x for the whole tree (#6289; 7.x has advisories fixed only in 8). tar 8 has no
streams, so node-pre-gyp's `install` is patched (`patches/`, takes the download as `input`) and node-gyp
is lifted to 13. Test a change here with a fresh install and `--config.side-effects-cache=false`:
otherwise pnpm reuses the already downloaded binary and the install script never runs.
The packaged app loads it at runtime (`lib/sqlite3-binding.js`), so test the packaged build after
touching it.
Stay on 5.3.x: sqlcipher 6.0 dropped Windows and all prebuilt binaries (source builds on macOS/Linux
only), so Dependabot ignores its majors (#3271). Replacing it means a vault-format check, so ask first.

## CI / release

- `ci.yml`: ubuntu typecheck/lint/unit/build → windows E2E + package (artifacts kept 7 days).
  macOS is off since Dec 24 (Shay: GitHub's macOS runners were never free; he's setting up a Mac
  runner). To bring it back: the commented matrix entry in `ci.yml`, plus the required check
  "E2E + package (<os>)" on `main`. Until then nothing in CI tests the Mac build: run the E2E
  suite and `electron-builder --mac` on the Mac for changes that touch it.
- Rules for the pipelines (#7483), checked by `tests/unit/release-pipeline.test.ts`: every action pinned to a full
  commit with its version behind it (Dependabot updates both); checkout never keeps its token; in `release.yml` only
  the two publish jobs can write, and they run no packages; `scripts/check-sqlcipher.mjs` compares the downloaded
  SQLCipher files with the SHA-256 in it right after every install (another sqlcipher version needs new hashes);
  new package versions wait 7 days (`minimumReleaseAge`; named security fix: `minimumReleaseAgeExclude`).
- `release.yml`: on `v*` tag (must equal `package.json` version) builds the Windows NSIS `.exe`, then creates
  the GitHub Release with `latest.yml` for electron-updater. **The macOS `.dmg` files (x64 + arm64) are built
  on the Mac** (Shay, Dec 24): on the merged release commit, `scripts/release-mac.sh build` (builds, checks,
  E2E on the packaged app), then push the tag, wait for the Release workflow, then
  `scripts/release-mac.sh upload`. A release is complete with 8 assets.
- macOS builds are ad-hoc signed by `scripts/after-pack.js` (kept from electron-builder 25, which could not ad-hoc sign itself;
  `identity: null`, hardened runtime off). CI runs `codesign --verify --deep --strict`. Windows unsigned.
- App icon (#2733): `resources/icon.svg` is the source; `scripts/make-icons.mjs` renders `icon.png` /
  `icon.ico` / `icon.icns` next to it (run it from a scratch folder with `sharp` + `png2icons`
  installed, see the script header). `win.signAndEditExecutable: true` stamps the .ico into the
  .exe (rcedit, no signing). CI checks the packaged exe + installer icon (`scripts/check-win-icon.ps1`,
  compares 32 px pixels against `resources/icon.ico`) and that each `.app` bundles `icon.icns` byte for byte.

- Release bumps skip the heavy CI (Shay, Nov 14). The `Detect release bump` job runs
  `scripts/is-version-bump.mjs <base> <head>` (merge-base diff): when only the version lines in `package.json`
  and `CHANGELOG.md` change, every step of the `E2E + package` matrix job is skipped (per step, not per job: a skipped matrix job reports one unexpanded check name, and the required per-OS checks never arrive). The tag's release workflow still builds and checks everything.
  Keep a release commit to exactly those edits, or it gets the full run. New version files go in the script's `RULES`.

## Known debt

See the `Audit: Nexus SSH` card in GroundStation and its follow-up cards. Lint is at 0 warnings
and `--max-warnings 0` keeps it there (#2357): type SQLite rows (`HostRow` & co. in `vault/crud.ts`)
instead of `any`, and prefix a deliberately unused argument with `_`. The one `console.log` left is
the updater's main-process log (disabled with a reason).
