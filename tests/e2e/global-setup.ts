import { createRequire } from 'node:module';
import path from 'node:path';
import { asarOf, requireTestBuild } from '../../scripts/build-kind';

// Electron 44 downloads its binary lazily on first use. With several Playwright workers that
// download races: one worker launches while another is still extracting, and dyld finds a
// truncated Electron Framework. Resolving the path here downloads it once, before any worker starts.
export default function globalSetup(): void {
  const executable = process.env.NEXUS_E2E_EXECUTABLE;
  const code = executable ? asarOf(executable) : path.resolve(__dirname, '../../dist/main/index.js');
  // A release build ignores the test profile and would open the real one (#7478).
  requireTestBuild(code);
  if (executable) return; // packaged app: no dev Electron needed
  const electronPath = createRequire(__filename)('electron') as string;
  console.log(`Electron binary: ${electronPath}`);
}
