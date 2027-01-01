import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asarOf, isTestBuild, requireTestBuild } from '../../scripts/build-kind';
import { codeProblems, fuseProblems } from '../../scripts/check-release-build.mjs';

// #7478: what we publish has no test switches and no debug option. Only `pnpm build:test` has them.
const root = path.resolve(__dirname, '../..');
const read = (file: string) => readFileSync(path.join(root, file), 'utf8').replaceAll('\r\n', '\n');
const scripts = JSON.parse(read('package.json')).scripts as Record<string, string>;

describe('the two builds', () => {
  let dir: string;
  const out = (kind: string) => path.join(dir, kind, 'index.js');

  /** The app's own esbuild command from package.json, with the file it makes in a temp folder. */
  function build(kind: string, extra: string[]): void {
    const args = scripts['build:main'].split(' ').slice(1).filter((a) => !a.startsWith('--outdir') && !a.startsWith('src/'));
    // The installed file is a script on Windows, and the program itself elsewhere.
    const esbuild = path.join(root, 'node_modules/esbuild/bin/esbuild');
    const [command, ...first] = process.platform === 'win32' ? [process.execPath, esbuild] : [esbuild];
    execFileSync(
      command,
      [...first, 'src/main/index.ts', ...args, `--outfile=${out(kind)}`, ...extra],
      { cwd: root, stdio: 'pipe' },
    );
  }

  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'nexus-build-kind-'));
    build('release', []);
    const extra = /^pnpm build:main (\S+) &&/.exec(scripts['build:test'])![1];
    build('test', [extra]);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('has the switches in the test build only', () => {
    expect(isTestBuild(out('test'))).toBe(true);
    expect(codeProblems(readFileSync(out('test')))).toContain('test switch in the code: NEXUS_USER_DATA_DIR');
    expect(isTestBuild(out('release'))).toBe(false);
    // What tests/e2e/global-setup.ts asks before any app is started.
    expect(() => requireTestBuild(out('test'))).not.toThrow();
    expect(() => requireTestBuild(out('release'))).toThrow('is not a test build');
    expect(() => requireTestBuild(path.join(dir, 'missing.js'))).toThrow();
    expect(codeProblems(readFileSync(out('release')))).toEqual([]);
  });

  it('finds the app.asar next to the executable', () => {
    expect(asarOf(path.join('a', 'win-unpacked', 'Nexus.exe'))).toBe(path.join('a', 'win-unpacked', 'resources', 'app.asar'));
    expect(asarOf(path.join('Nexus.app', 'Contents', 'MacOS', 'Nexus'))).toBe(
      path.join('Nexus.app', 'Contents', 'Resources', 'app.asar'),
    );
  });

  it('reads the switches in one file', () => {
    const files: string[] = [];
    (function walk(folder: string) {
      for (const e of readdirSync(path.join(root, folder), { withFileTypes: true })) {
        const file = `${folder}/${e.name}`;
        if (e.isDirectory()) walk(file);
        else if (/env\b.*NEXUS_/.test(read(file))) files.push(file);
      }
    })('src');
    expect(files).toEqual(['src/main/test-hooks.ts']);
  });
});

describe('fuses of a release', () => {
  const wire = (fuses: string, version = 1) =>
    Buffer.concat([
      Buffer.from('...dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX'),
      Buffer.from([version, fuses.length]),
      Buffer.from(fuses),
    ]);

  it('accepts the ones after-pack.js sets', () => {
    expect(fuseProblems(wire('010011000'))).toEqual([]);
  });

  it('refuses the debug option, an unknown version, a second wrong copy and no fuses at all', () => {
    expect(fuseProblems(wire('010111000'))).toEqual(['fuse nodeCliInspect is 1, not 0']);
    expect(fuseProblems(wire('010011000', 2))).toEqual(['unknown fuse version 2']);
    expect(fuseProblems(Buffer.concat([wire('010011000'), wire('110011000')]))).toEqual(['fuse runAsNode is 1, not 0']);
    expect(fuseProblems(Buffer.from('nothing'))).toEqual(['no fuses found']);
  });
});

describe('everything we publish', () => {
  const check = 'node scripts/check-release-build.mjs';
  const mac = /node scripts\/check-release-build\.mjs "\$app"/;

  it('is checked after the last packaging, and is not a test build', () => {
    const release = read('.github/workflows/release.yml');
    const jobs = release.split(/^ {2}(?=[\w-]+:\n)/m);
    const windows = jobs.find((j) => j.startsWith('windows:'))!;
    expect(windows).not.toContain('build:test');
    expect(windows.indexOf(`${check} dist-release/win-unpacked`)).toBeGreaterThan(windows.indexOf('electron-builder --win'));

    for (const text of [jobs.find((j) => j.startsWith('macos:'))!, read('scripts/release-mac.sh')]) {
      // Test build first, then the release build goes over it in dist/.
      const order = ['pnpm build:test', 'directories.output=dist-test', 'playwright test', 'pnpm build\n', 'electron-builder --mac --publish never\n'];
      const places = order.map((part) => text.indexOf(part));
      expect(places.every((p) => p >= 0), String(places)).toBe(true);
      expect(places).toEqual([...places].sort((a, b) => a - b));
      expect(text.search(mac)).toBeGreaterThan(places.at(-1)!);
    }
  });
});
