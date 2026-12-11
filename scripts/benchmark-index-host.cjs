const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { glob } = require('glob');
const { build } = require('esbuild');
const { runTests } = require('@vscode/test-electron');

// Full production-index comparison in a real VS Code host: the before snapshot's
// FileTracker/ResourceIndexer versus the final checkout's, each with both engines.
const root = path.resolve(__dirname, '..');
const exclude = '**/{build,.hvigor,oh_modules,node_modules,.git}/**';
const hash = value => createHash('sha256').update(value).digest('hex');

async function fingerprint(project) {
  const names = (await glob(['**/*.ets', '**/*.json5', 'hvigorw', 'hvigorw.bat', '**/resources/**'], {
    cwd: project, nodir: true, dot: true, follow: false, ignore: [exclude],
  })).sort();
  const metadata = [], content = createHash('sha256');
  for (const relative of names) {
    const absolute = path.join(project, relative);
    const stat = await fs.lstat(absolute);
    metadata.push([relative, stat.size, stat.mtimeMs, stat.isSymbolicLink()]);
    if (!stat.isSymbolicLink()) { content.update(relative); content.update('\0'); content.update(await fs.readFile(absolute)); content.update('\0'); }
  }
  return { paths: names.length, metadataSha256: hash(JSON.stringify(metadata)), contentSha256: content.digest('hex') };
}

async function bundleVariant(sourceRoot, outfile) {
  const entry = path.join(path.dirname(outfile), `${path.basename(outfile, '.cjs')}-entry.ts`);
  const source = file => JSON.stringify(path.join(sourceRoot, 'src', file));
  await fs.writeFile(entry, [
    `export { ResourceIndexer } from ${source('resource/resourceIndexer')};`,
    `export { HarmonyProjectFileTracker } from ${source('project/fileTracker')};`,
    `export { HarmonyEventBus } from ${source('core/eventBus')};`,
    `export { initializeAnalysisEngine, disposeAnalysisEngine } from ${source('analysis/engine')};`,
  ].join('\n'));
  await build({ entryPoints: [entry], outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18', external: ['vscode'],
    nodePaths: [path.join(root, 'node_modules')], logLevel: 'error' });
  const hashes = {};
  for (const file of ['project/fileTracker.ts', 'resource/resourceIndexer.ts', 'analysis/engine.ts', 'analysis/nativeClient.ts', 'utils/indexing.ts']) {
    hashes[file] = hash(await fs.readFile(path.join(sourceRoot, 'src', file)));
  }
  return hashes;
}

async function main() {
  const args = process.argv.slice(2);
  const option = (name, fallback) => { const index = args.indexOf(name); return index < 0 ? fallback : args[index + 1]; };
  const project = path.resolve(option('--project', ''));
  const baselineRoot = path.resolve(option('--baseline-root', ''));
  const sourceRoot = path.resolve(option('--source-root', root));
  const iterations = Number(option('--iterations', '20')), warmup = Number(option('--warmup', '2'));
  if (!Number.isInteger(iterations) || iterations < 2 || iterations > 100 || !Number.isInteger(warmup) || warmup < 0 || warmup > 10) throw new Error('Expected --iterations 2..100 and --warmup 0..10.');
  await fs.access(path.join(project, 'build-profile.json5'));
  for (const variant of [baselineRoot, sourceRoot]) {
    if (!fsSync.existsSync(path.join(variant, 'dist', 'native', `${process.platform}-${process.arch}`, 'harmony-core'))) throw new Error(`Missing bundled native core under ${variant}.`);
  }
  const executable = path.resolve(option('--vscode-executable', process.env.HARMONY_TEST_VSCODE_EXECUTABLE
    ?? path.join(root, '.vscode-test', `vscode-${process.platform}-${process.arch}-1.136.1`, 'Visual Studio Code.app', 'Contents', 'MacOS', 'Code')));
  if (!fsSync.existsSync(executable)) throw new Error('Supply --vscode-executable pointing to an installed test VS Code executable.');
  const output = path.resolve(option('--output', path.join(os.tmpdir(), 'harmony-index-host.json')));
  const relative = path.relative(project, output);
  if (!relative || (!relative.startsWith('..' + path.sep) && !path.isAbsolute(relative))) throw new Error('Write reports outside the original project.');
  const original = await fingerprint(project);
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'harmony-index-host-'));
  try {
    const before = path.join(temporary, 'before.cjs'), after = path.join(temporary, 'after.cjs');
    const codeHashes = { before: await bundleVariant(baselineRoot, before), after: await bundleVariant(sourceRoot, after) };
    const extension = path.join(temporary, 'extension'), profile = path.join(temporary, 'profile');
    await fs.mkdir(extension, { recursive: true }); await fs.mkdir(path.join(profile, 'User'), { recursive: true });
    await fs.writeFile(path.join(extension, 'package.json'), JSON.stringify({ name: 'harmony-index-benchmark', version: '0.0.0', publisher: 'local-benchmark', engines: { vscode: '^1.85.0' }, main: './extension.js', activationEvents: ['onStartupFinished'] }));
    await fs.writeFile(path.join(extension, 'extension.js'), 'exports.activate = function () {};\n');
    const settings = { 'harmony.analysisEngine': 'typescript', 'task.allowAutomaticTasks': 'off', 'files.autoSave': 'off',
      'workbench.startupEditor': 'none', 'git.enabled': false, 'git.autofetch': false, 'telemetry.telemetryLevel': 'off',
      'extensions.autoCheckUpdates': false, 'extensions.autoUpdate': false, 'typescript.disableAutomaticTypeAcquisition': true };
    await fs.writeFile(path.join(profile, 'User', 'settings.json'), JSON.stringify(settings));
    const configuration = path.join(temporary, 'configuration.json'), hostOutput = path.join(temporary, 'host-result.json');
    await fs.writeFile(configuration, JSON.stringify({ project, iterations, warmup, output: hostOutput,
      variants: { before: { bundle: before, extensionRoot: baselineRoot }, after: { bundle: after, extensionRoot: sourceRoot } } }));
    const tests = path.join(temporary, 'indexBenchmark.cjs');
    await build({ entryPoints: [path.join(root, 'test/e2e/indexBenchmark.ts')], outfile: tests, bundle: true, platform: 'node', format: 'cjs', target: 'node18', external: ['vscode'], logLevel: 'error' });
    try {
      await runTests({ vscodeExecutablePath: executable, extensionDevelopmentPath: extension, extensionTestsPath: tests,
        launchArgs: [project, '--disable-extensions', `--user-data-dir=${profile}`, `--extensions-dir=${path.join(temporary, 'extensions')}`],
        extensionTestsEnv: { HARMONY_INDEX_HOST_CONFIG: configuration } });
    } catch (error) {
      const failure = await fs.readFile(`${hostOutput}.error.txt`, 'utf8').catch(() => undefined);
      if (failure) console.error(failure);
      throw error;
    }
    const report = JSON.parse(await fs.readFile(hostOutput, 'utf8'));
    const final = await fingerprint(project);
    report.originalProjectUnchanged = JSON.stringify(original) === JSON.stringify(final);
    report.inputFingerprint = { before: original, after: final };
    report.codeHashes = codeHashes; report.sourceRoot = sourceRoot; report.baselineRoot = baselineRoot;
    report.loadAverage = os.loadavg();
    await fs.writeFile(output, JSON.stringify(report, null, 2) + '\n');
    if (!report.originalProjectUnchanged) throw new Error(`Original project changed during the benchmark; discard measurements: ${output}`);
    console.log(`Index benchmark report: ${output}`);
  } finally { await fs.rm(temporary, { recursive: true, force: true }); }
}

main().catch(error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
