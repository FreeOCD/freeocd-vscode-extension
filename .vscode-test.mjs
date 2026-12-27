import { mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig } from '@vscode/test-cli';

const baseTestDataDir = join(
  process.platform === 'win32' ? (process.env.RUNNER_TEMP ?? process.env.TEMP ?? tmpdir()) : '/tmp',
  'freeocd-vscode-test'
);
const userDataDir = join(baseTestDataDir, 'user-data');
const extensionsDir = join(baseTestDataDir, 'extensions');
const workspaceFolder = join(baseTestDataDir, 'workspace');

mkdirSync(userDataDir, { recursive: true });
mkdirSync(extensionsDir, { recursive: true });
mkdirSync(workspaceFolder, { recursive: true });

// Pinned so test runs are reproducible and the CI download cache key is
// stable. Must satisfy engines.vscode in package.json (checked below).
export const VSCODE_TEST_VERSION = '1.151.1';

const { engines } = JSON.parse(readFileSync(join(import.meta.dirname, 'package.json'), 'utf8'));
const [min, pin] = [engines.vscode.replace(/^\^/, ''), VSCODE_TEST_VERSION].map((v) => v.split('.').map(Number));
const cmp = pin.map((n, i) => n - min[i]).find((d) => d !== 0) ?? 0;
if (pin[0] !== min[0] || cmp < 0) {
  throw new Error(`VSCODE_TEST_VERSION ${VSCODE_TEST_VERSION} does not satisfy engines.vscode ${engines.vscode}`);
}

export default defineConfig({
  files: 'out/test/**/*.test.js',
  version: VSCODE_TEST_VERSION,
  extensionDevelopmentPath: import.meta.dirname,
  workspaceFolder,
  launchArgs: [
    '--disable-workspace-trust',
    `--user-data-dir=${userDataDir}`,
    `--extensions-dir=${extensionsDir}`
  ],
  mocha: {
    timeout: 20000
  }
});
