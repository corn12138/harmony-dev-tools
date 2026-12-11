const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { spawnSync } = require('node:child_process');
const { build } = require('esbuild');

const root = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
const value = name => {
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
};
const sourceRoot = path.resolve(value('--source-root') ?? root);
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'harmony-project-benchmark-'));
async function main() {
try {
  const entry = path.join(__dirname, 'benchmark-project.ts');
  const globRequire = createRequire(require.resolve('glob'));
  const output = path.join(directory, 'benchmark.cjs');
  await build({
    entryPoints: [entry], outfile: output, bundle: true, platform: 'node', format: 'cjs', target: 'node18',
    plugins: [{ name: 'benchmark-adapters', setup(build) {
      build.onResolve({ filter: /^benchmark-source\// }, input => ({ path: path.join(sourceRoot, 'src', input.path.slice('benchmark-source/'.length) + '.ts') }));
      build.onResolve({ filter: /^benchmark-glob$/ }, () => ({ path: 'glob', namespace: 'benchmark' }));
      build.onResolve({ filter: /^vscode$/ }, () => ({ path: 'vscode', namespace: 'benchmark' }));
      build.onResolve({ filter: /^\.\.\/analysis\/engine$/ }, () => ({ path: 'engine-owner', namespace: 'benchmark' }));
      build.onLoad({ filter: /.*/, namespace: 'benchmark' }, input => ({
        contents: input.path === 'vscode'
          ? `export { Uri, RelativePattern, EventEmitter, workspace } from ${JSON.stringify(entry)};`
          : input.path === 'engine-owner'
            ? `export { getBenchmarkEngine as getAnalysisEngine } from ${JSON.stringify(entry)};`
            : `export { glob } from ${JSON.stringify(require.resolve('glob'))}; export { minimatch } from ${JSON.stringify(globRequire.resolve('minimatch'))};`,
        resolveDir: root, loader: 'ts',
      }));
    } }],
  });
  const result = spawnSync(process.execPath, [output, ...args], {
    cwd: root, stdio: 'inherit', env: { ...process.env, HARMONY_PROJECT_BENCHMARK: '1' },
  });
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
