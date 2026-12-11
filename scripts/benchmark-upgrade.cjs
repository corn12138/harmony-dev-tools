const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { build } = require('esbuild');
const root = path.resolve(__dirname, '..');
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'harmony-upgrade-benchmark-'));
async function main() {
  try {
    await build({ entryPoints: [path.join(root, 'src/upgrade/worker.ts')], outfile: path.join(directory, 'worker.cjs'),
      bundle: true, platform: 'node', format: 'cjs', target: 'node18' });
    await build({ entryPoints: [path.join(__dirname, 'benchmark-upgrade.ts')], outfile: path.join(directory, 'benchmark.cjs'),
      bundle: true, platform: 'node', format: 'cjs', target: 'node18' });
    const result = spawnSync(process.execPath, [path.join(directory, 'benchmark.cjs'), '--worker', path.join(directory, 'worker.cjs'),
      '--extension-root', root, ...process.argv.slice(2)], { cwd: root, stdio: 'inherit' });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}
void main();
