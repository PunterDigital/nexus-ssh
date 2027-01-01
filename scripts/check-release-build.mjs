// Checks the app we are about to publish without starting it (#7478): no test switches in its code, and
// the Electron fuses of scripts/after-pack.js. Started, a release build would open the real profile.
// Usage: node scripts/check-release-build.mjs <win-unpacked folder or Nexus.app>
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const SENTINEL = 'dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX';
/** Place in Electron's fuse wire (version 1), and whether we want it on. */
const FUSES = {
  runAsNode: [0, false],
  cookieEncryption: [1, true],
  nodeOptions: [2, false],
  nodeCliInspect: [3, false],
  asarIntegrity: [4, true],
  onlyLoadFromAsar: [5, true],
  fileProtocolPrivileges: [7, false],
};

/** What is wrong with the code in an app.asar. */
export function codeProblems(asar) {
  const names = new Set(asar.toString('latin1').match(/\bNEXUS_[A-Z_]+/g));
  return [...names].map((name) => `test switch in the code: ${name}`);
}

/** What is wrong with the fuses in an Electron binary. */
export function fuseProblems(binary) {
  const problems = [];
  let wires = 0;
  for (let at = binary.indexOf(SENTINEL); at >= 0; at = binary.indexOf(SENTINEL, at + 1)) {
    wires++;
    const start = at + SENTINEL.length;
    if (binary[start] !== 1) problems.push(`unknown fuse version ${binary[start]}`);
    for (const [name, [place, on]] of Object.entries(FUSES)) {
      const value = place < binary[start + 1] ? String.fromCharCode(binary[start + 2 + place]) : '?';
      if (value !== (on ? '1' : '0')) problems.push(`fuse ${name} is ${value}, not ${on ? 1 : 0}`);
    }
  }
  return wires ? problems : ['no fuses found'];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const app = process.argv[2];
  if (!app) {
    console.error('usage: node scripts/check-release-build.mjs <win-unpacked folder or Nexus.app>');
    process.exit(2);
  }
  const [asar, binary] = app.replace(/[\\/]+$/, '').endsWith('.app')
    ? ['Contents/Resources/app.asar', 'Contents/Frameworks/Electron Framework.framework/Electron Framework']
    : ['resources/app.asar', 'Nexus.exe'];
  const problems = [
    ...codeProblems(readFileSync(path.join(app, asar))),
    ...fuseProblems(readFileSync(path.join(app, binary))),
  ];
  if (problems.length) {
    console.error(`${app} is not a release build:`);
    for (const p of problems) console.error(`  ✗ ${p}`);
    process.exit(1);
  }
  console.log(`${app}: no test switches, fuses as they should be`);
}
