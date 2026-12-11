const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { build } = require('esbuild');

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'harmony-analysis-benchmark-'));
async function main() {
try {
  const root = path.resolve(__dirname, '..');
  const option = name => {
    const index = process.argv.indexOf(name);
    if (index < 0) return undefined;
    if (!process.argv[index + 1]) throw new Error(`Missing value for ${name}`);
    return process.argv[index + 1];
  };
  const sourceRoot = path.resolve(option('--source-root') ?? root);
  const extensionRoot = path.resolve(option('--extension-root') ?? sourceRoot);
  const entry = path.join(__dirname, 'benchmark-analysis.ts');
  const output = path.join(directory, 'benchmark.cjs');
  await build({ entryPoints: [entry], outfile: output,
    bundle: true, platform: 'node', format: 'cjs', target: 'node18',
    plugins: [{ name: 'measured-source', setup(build) {
      build.onResolve({ filter: /^\.\.\/src\// }, args => args.importer === entry
        ? { path: path.join(sourceRoot, args.path.slice(3) + '.ts') } : undefined);
    } }],
  });
  const result = spawnSync(process.execPath, [output, extensionRoot, sourceRoot,
    process.argv.includes('--observe-native') ? 'observe' : 'quiet'], { stdio: 'inherit' });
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
