// Checks the SQLCipher files that installing @journeyapps/sqlcipher downloads, by exact content (#7483).
// Run it right after the install, before anything loads or packages them.
// Usage: node scripts/check-sqlcipher.mjs [other platform-arch that must be there too, e.g. darwin-x64]
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_DIR = fileURLToPath(
  new URL('../node_modules/@journeyapps/sqlcipher', import.meta.url)
);

// SHA-256 of node_sqlite3.node in the files published for this version. For another version, get
// each one from its own download and compare it on a second machine before changing it here.
export const VERSION = '5.3.1';
export const HASHES = {
  'win32-x64': 'be14415d35ac1f2d96fc83f3a13e1827440905df3ae42898ee816681fd5adc9d',
  'darwin-arm64': '306cace5d3be6f19aa8fc5041546187ed19824e61457916dbdeef1cc6c1b8b9a',
  'darwin-x64': '13baeee0ee521f9a642cbe873edeac44eaf540dcad4d68013bfa0392805bb17b',
  // Never shipped: CI's checks run on it.
  'linux-x64': '13e1184390b039e4a20acbe9963bd1b37d402f381bafc23c917e7c52c0cb5e51',
};

/** What is wrong with the files in `packageDir`; an empty list when all is well. */
export function problems(
  packageDir,
  required,
  { version = VERSION, hashes = HASHES } = {}
) {
  const found = JSON.parse(
    readFileSync(path.join(packageDir, 'package.json'), 'utf8')
  ).version;
  if (found !== version)
    return [`sqlcipher is ${found}, but the hashes here are for ${version}`];

  const list = [];
  const binding = path.join(packageDir, 'lib', 'binding');
  const files = existsSync(binding)
    ? readdirSync(binding, { recursive: true, withFileTypes: true })
        .filter((entry) => !entry.isDirectory())
        .map((entry) =>
          path
            .relative(binding, path.join(entry.parentPath, entry.name))
            .replaceAll('\\', '/')
        )
    : [];
  const expected = new Map(
    Object.entries(hashes).map(([p, hash]) => [`napi-v6-${p}/node_sqlite3.node`, hash])
  );

  for (const file of files) {
    const hash = expected.get(file);
    if (!hash) {
      list.push(`${file} is not a file we know`);
      continue;
    }
    const actual = createHash('sha256')
      .update(readFileSync(path.join(binding, file)))
      .digest('hex');
    if (actual !== hash) list.push(`${file} has another hash: ${actual}`);
  }
  for (const platform of required) {
    if (!files.includes(`napi-v6-${platform}/node_sqlite3.node`))
      list.push(`the file for ${platform} is missing`);
  }
  return list;
}

// By name, not by full path: a linked folder must not turn the check off without a word.
if (path.basename(process.argv[1] ?? '') === 'check-sqlcipher.mjs') {
  const required = [`${process.platform}-${process.arch}`, ...process.argv.slice(2)];
  const list = problems(PACKAGE_DIR, required);
  for (const problem of list) console.error(`SQLCipher check: ${problem}`);
  if (list.length) process.exit(1);
  console.log(
    `SQLCipher ${VERSION}: the files for ${required.join(' and ')} are the known ones.`
  );
}
