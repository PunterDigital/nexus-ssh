// Is this a test build (`pnpm build:test`) or the one we release (`pnpm build`)? (#7478)
// A test build has the test switches of src/main/test-hooks.ts in it, so their names are the mark.
const fs = require('fs');
const path = require('path');

const MARK = 'NEXUS_USER_DATA_DIR';

/** `file`: the built dist/main/index.js, or a packaged app.asar. */
const isTestBuild = (file) => fs.readFileSync(file).includes(MARK);

/** The app.asar of a packaged app, from the path of its executable. */
function asarOf(executable) {
  const dir = path.dirname(executable);
  const mac = path.basename(dir) === 'MacOS';
  return mac ? path.join(dir, '../Resources/app.asar') : path.join(dir, 'resources/app.asar');
}

/** The browser tests call this first: a release build ignores the test profile and would open the real one. */
function requireTestBuild(file) {
  if (!isTestBuild(file)) {
    throw new Error(`${file} is not a test build. Run "pnpm build:test" first (and package it again).`);
  }
}

module.exports = { isTestBuild, asarOf, requireTestBuild };
