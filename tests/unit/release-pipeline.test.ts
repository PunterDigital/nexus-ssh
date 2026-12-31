import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HASHES, VERSION, problems } from '../../scripts/check-sqlcipher.mjs';

const root = path.resolve(__dirname, '../..');
const read = (file: string) =>
  readFileSync(path.join(root, file), 'utf8').replaceAll('\r\n', '\n');
const workflows = readdirSync(path.join(root, '.github/workflows'))
  .filter((name) => /\.ya?ml$/.test(name))
  .map((name) => ({ name, text: read(`.github/workflows/${name}`) }));
const release = read('.github/workflows/release.yml');

/** The text of each job, by its id. */
function jobs(text: string): Record<string, string> {
  const parts = text.slice(text.indexOf('\njobs:\n') + 7).split(/^ {2}([\w-]+):\n/m);
  const result: Record<string, string> = {};
  for (let i = 1; i < parts.length; i += 2) result[parts[i]] = parts[i + 1];
  return result;
}

const steps = (text: string) => text.split(/^ {6}- /m).slice(1);

describe('check-sqlcipher', () => {
  const sha = (text: string) => createHash('sha256').update(text).digest('hex');
  const known = {
    version: '1.0.0',
    hashes: { 'win32-x64': sha('win'), 'darwin-x64': sha('mac') },
  };
  let dir: string;

  const put = (file: string, text: string) => {
    const target = path.join(dir, 'lib/binding', file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, text);
  };

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'nexus-sqlcipher-'));
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: '1.0.0' }));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('accepts the known files', () => {
    put('napi-v6-win32-x64/node_sqlite3.node', 'win');
    put('napi-v6-darwin-x64/node_sqlite3.node', 'mac');
    expect(problems(dir, ['win32-x64', 'darwin-x64'], known)).toEqual([]);
  });

  it('refuses a changed file, also for a platform that was not asked for', () => {
    put('napi-v6-win32-x64/node_sqlite3.node', 'win');
    put('napi-v6-darwin-x64/node_sqlite3.node', 'other');
    expect(problems(dir, ['win32-x64'], known)).toEqual([
      `napi-v6-darwin-x64/node_sqlite3.node has another hash: ${sha('other')}`,
    ]);
  });

  it('refuses a file it does not know', () => {
    put('napi-v6-win32-x64/node_sqlite3.node', 'win');
    put('napi-v6-win32-x64/extra.dll', 'x');
    expect(problems(dir, ['win32-x64'], known)).toEqual([
      'napi-v6-win32-x64/extra.dll is not a file we know',
    ]);
  });

  it('refuses a missing file', () => {
    expect(problems(dir, ['win32-x64'], known)).toEqual([
      'the file for win32-x64 is missing',
    ]);
  });

  it('refuses another version of the package', () => {
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: '1.0.1' }));
    put('napi-v6-win32-x64/node_sqlite3.node', 'win');
    expect(problems(dir, ['win32-x64'], known)).toEqual([
      'sqlcipher is 1.0.1, but the hashes here are for 1.0.0',
    ]);
  });

  it('knows a hash for every platform we ship, for the version in the lockfile', () => {
    expect(Object.keys(HASHES)).toEqual(
      expect.arrayContaining(['win32-x64', 'darwin-arm64', 'darwin-x64'])
    );
    for (const hash of Object.values(HASHES)) expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(read('pnpm-lock.yaml')).toContain(`'@journeyapps/sqlcipher@${VERSION}':`);
  });
});

describe('workflows', () => {
  it('pin every action to a full commit, with its version in a comment', () => {
    const uses = workflows.flatMap(({ text }) =>
      text.split('\n').filter((l) => /^\s*(- )?["']?uses["']?\s*:/.test(l))
    );
    expect(uses.length).toBeGreaterThan(0);
    for (const line of uses) expect(line).toMatch(/uses: [\w./-]+@[0-9a-f]{40} # v\d/);
  });

  it('never leave the checkout token behind', () => {
    const checkouts = workflows.flatMap(({ text }) =>
      steps(text).filter((s) => s.includes('uses: actions/checkout@'))
    );
    expect(checkouts.length).toBeGreaterThan(0);
    for (const step of checkouts)
      expect(step).toMatch(/^ {10}persist-credentials: false$/m);
  });

  it('check the SQLCipher files right after every install and every download', () => {
    for (const { name, text } of workflows) {
      const all = Object.values(jobs(text)).flatMap(steps);
      all.forEach((step, i) => {
        const next = all[i + 1] ?? '';
        if (step.includes('pnpm install'))
          expect(next, name).toContain('node scripts/check-sqlcipher.mjs');
        if (step.includes('--target_arch=x64'))
          expect(next, name).toContain('node scripts/check-sqlcipher.mjs darwin-x64');
      });
    }
    const mac = read('scripts/release-mac.sh');
    expect(mac).toMatch(
      /pnpm install --frozen-lockfile\n\s+node scripts\/check-sqlcipher\.mjs\n/
    );
    expect(mac).toMatch(
      /ls lib\/binding\n\s+\)\n\s+node scripts\/check-sqlcipher\.mjs darwin-x64\n/
    );
  });

  it('give the build jobs of a release read access only, and run no packages where it can write', () => {
    expect(release).toMatch(/^permissions:\n {2}contents: read\n\n/m);
    const all = jobs(release);
    expect(Object.keys(all)).toEqual(['windows', 'macos', 'publish', 'publish-macos']);
    for (const id of ['windows', 'macos'])
      expect(all[id]).not.toMatch(/permissions:|: write/);
    for (const id of ['publish', 'publish-macos'])
      expect(all[id]).not.toMatch(/\b(pnpm|npm|npx)\b/);
  });
});

describe('new package versions', () => {
  it('wait a week, in pnpm and in Dependabot', () => {
    expect(read('pnpm-workspace.yaml')).toMatch(/^minimumReleaseAge: 10080$/m);
    const npm = read('.github/dependabot.yml')
      .split('- package-ecosystem: ')
      .find((s) => s.startsWith('npm'));
    expect(npm).toMatch(/ {4}cooldown:\n {6}default-days: 7\n/);
  });
});
