const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const vitest = path.join(path.dirname(require.resolve('vitest/package.json')), 'vitest.mjs');
for (const args of [
  [path.join(__dirname, 'build-native.cjs')],
  [vitest, 'run', 'test/nativeParity.test.ts', 'test/nativeImportsParity.test.ts', '--maxWorkers=1'],
]) {
  const result = spawnSync(process.execPath, args, {
    cwd: root, stdio: 'inherit', env: { ...process.env, HARMONY_NATIVE_TESTS: '1' },
  });
  if (result.error || result.status !== 0) {
    console.error(result.error ?? `Native verification exited with ${result.status ?? result.signal}`);
    process.exitCode = 1;
    break;
  }
}
