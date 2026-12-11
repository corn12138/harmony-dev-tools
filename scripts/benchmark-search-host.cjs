const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const ts = require('typescript');
const { glob } = require('glob');
const { build } = require('esbuild');
const { runTests } = require('@vscode/test-electron');

const root = path.resolve(__dirname, '..');
const resourcePatterns = ['**/resources/base/element/*.json', '**/resources/base/media/*', '**/resources/base/profile/*.json'];
const hash = value => createHash('sha256').update(value).digest('hex');

function readConstant(source, file, requested) {
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const constants = new Map();
  for (const statement of parsed.statements) if (ts.isVariableStatement(statement)) {
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name)) constants.set(declaration.name.text, declaration.initializer);
    }
  }
  const evaluate = node => {
    if (!node) throw new Error(`Missing ${requested} in ${file}`);
    if (ts.isAsExpression(node) || ts.isParenthesizedExpression(node)) return evaluate(node.expression);
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
    if (ts.isArrayLiteralExpression(node)) return node.elements.map(evaluate);
    if (ts.isIdentifier(node)) return evaluate(constants.get(node.text));
    if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map(span => String(evaluate(span.expression)) + span.literal.text).join('');
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'join') {
      const receiver = evaluate(node.expression.expression);
      if (Array.isArray(receiver) && node.arguments.length === 1) return receiver.join(evaluate(node.arguments[0]));
    }
    throw new Error(`Unsupported constant expression for ${requested} in ${file}; update the benchmark adapter explicitly.`);
  };
  return evaluate(constants.get(requested));
}

async function readStrategy(sourceRoot, requireUnion) {
  const trackerFile = path.join(sourceRoot, 'src/project/fileTracker.ts');
  const resourceFile = path.join(sourceRoot, 'src/resource/resourceIndexer.ts');
  const excludeFile = path.join(sourceRoot, 'src/utils/indexing.ts');
  const [tracker, resource, exclusions] = await Promise.all([fs.readFile(trackerFile, 'utf8'), fs.readFile(resourceFile, 'utf8'), fs.readFile(excludeFile, 'utf8')]);
  const patterns = readConstant(tracker, trackerFile, 'TRACKED_PATTERNS');
  if (!Array.isArray(patterns) || patterns.length !== 9 || patterns.some(pattern => typeof pattern !== 'string')) throw new Error('Expected the established nine project search patterns.');
  for (const pattern of resourcePatterns) if (!resource.includes(pattern)) throw new Error('Resource search patterns changed; update the benchmark explicitly.');
  return {
    patterns, union: requireUnion ? readConstant(tracker, trackerFile, 'TRACKED_SEARCH_PATTERN') : undefined,
    exclude: readConstant(exclusions, excludeFile, 'INDEX_EXCLUDE_GLOB'),
    codeHashes: { fileTracker: hash(tracker), resourceIndexer: hash(resource), indexing: hash(exclusions) },
  };
}

async function fingerprint(project, patterns, exclude) {
  const names = [...new Set(await glob([...patterns, ...resourcePatterns], {
    cwd: project, nodir: true, dot: true, follow: false, ignore: [exclude],
  }))].sort();
  const metadata = [], content = createHash('sha256'); let contentFiles = 0;
  for (const relative of names) {
    const absolute = path.join(project, relative);
    const stat = await fs.lstat(absolute);
    metadata.push([relative, stat.size, stat.mtimeMs, stat.isSymbolicLink()]);
    if (!stat.isSymbolicLink() && (relative.endsWith('.ets') || /\/resources\/base\/element\/[^/]+\.json$/.test(relative))) {
      content.update(relative); content.update('\0'); content.update(await fs.readFile(absolute)); content.update('\0'); contentFiles++;
    }
  }
  return { paths: names.length, pathSha256: hash(JSON.stringify(names)), metadataSha256: hash(JSON.stringify(metadata)), sourceAndElementContentFiles: contentFiles, sourceAndElementContentSha256: content.digest('hex') };
}

async function createBoundaryFixture(directory) {
  const included = [
    'build-profile.json5', 'oh-package.json5', 'AppScope/app.json5', 'hvigor/hvigor-config.json5', 'hvigorw', 'hvigorw.bat',
    'entry/oh-package.json5', 'entry/src/main/module.json5', 'entry/src/main/ets/pages/Index.ets',
    'feature/src/main/ets/deep/页面,🙂.ets', '.hidden/src/main/ets/Hidden.ets', 'nested/entry/src/main/module.json5',
    'AppScope/resources/base/element/string.json',
    'entry/src/main/resources/base/element/string.json', 'entry/src/main/resources/base/element/media.json',
    'entry/src/main/resources/base/element/profile.json', 'entry/src/main/resources/base/element/build.json',
    'entry/src/main/resources/base/media/icon.png', 'entry/src/main/resources/base/media/Embedded.ets',
    'entry/src/main/resources/base/profile/pages.json', 'entry/src/main/resources/dark/element/string.json',
  ];
  const excluded = ['nested/build-profile.json5', 'nested/AppScope/app.json5', 'nested/hvigor/hvigor-config.json5', 'nested/hvigorw', 'README.md'];
  for (const name of ['build', '.hvigor', 'oh_modules', 'node_modules', '.git']) {
    excluded.push(`${name}/src/main/ets/Generated.ets`, `entry/src/main/resources/${name}/ignored.json`);
  }
  for (const relative of [...included, ...excluded]) {
    const destination = path.join(directory, relative);
    await fs.mkdir(path.dirname(destination), { recursive: true });
    const type = path.basename(relative, '.json');
    const content = relative.endsWith('.json')
      ? JSON.stringify({ [type]: [{ name: type === 'media' ? 'icon' : type === 'profile' ? 'pages' : 'shared', value: relative }] })
      : relative.endsWith('.ets') ? '// Search-only fixture.\n' : '';
    await fs.writeFile(destination, content);
  }
  // AppScope resources are covered by the resource indexer's searches, but are
  // intentionally absent from the project tracker's module-resource pattern.
  return { projectIncluded: included.filter(file => !file.startsWith('AppScope/resources/')), projectExcluded: excluded,
    collisionWinners: { 'app.media.icon': 'entry/src/main/resources/base/media/icon.png', 'app.profile.pages': 'entry/src/main/resources/base/profile/pages.json' } };
}

async function main() {
  const args = process.argv.slice(2), projects = [];
  const option = (name, fallback) => { const index = args.indexOf(name); return index < 0 ? fallback : args[index + 1]; };
  for (let index = 0; index < args.length; index++) if (args[index] === '--project') projects.push(path.resolve(args[++index]));
  if (!projects.length) throw new Error('Supply --project for each existing HarmonyOS project.');
  const iterations = Number(option('--iterations', '24')), warmup = Number(option('--warmup', '3'));
  if (!Number.isInteger(iterations) || iterations < 2 || iterations > 100 || !Number.isInteger(warmup) || warmup < 0 || warmup > 10) throw new Error('Expected --iterations 2..100 and --warmup 0..10.');
  const sourceRoot = path.resolve(option('--source-root', root));
  const baselineRoot = option('--baseline-root', '');
  const after = await readStrategy(sourceRoot, true);
  const before = baselineRoot ? await readStrategy(path.resolve(baselineRoot), false) : { patterns: after.patterns, exclude: after.exclude };
  if (JSON.stringify(before.patterns) !== JSON.stringify(after.patterns) || before.exclude !== after.exclude) throw new Error('The benchmark requires unchanged alternatives and exclusions.');
  if (after.union !== `{${before.patterns.join(',')}}`) throw new Error('The candidate is not the union of the baseline patterns.');
  const executable = path.resolve(option('--vscode-executable', process.env.HARMONY_TEST_VSCODE_EXECUTABLE
    ?? path.join(root, '.vscode-test', `vscode-${process.platform}-${process.arch}-1.136.1`, 'Visual Studio Code.app', 'Contents', 'MacOS', 'Code')));
  if (!fsSync.existsSync(executable)) throw new Error('Supply --vscode-executable pointing to an installed test VS Code executable.');
  const output = path.resolve(option('--output', path.join(os.tmpdir(), 'harmony-search-host.json')));
  if (projects.some(project => { const relative = path.relative(project, output); return !relative || (!relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)); })) throw new Error('Write reports outside the original projects.');
  for (const project of projects) await fs.access(path.join(project, 'build-profile.json5'));
  const original = await Promise.all(projects.map(project => fingerprint(project, before.patterns, before.exclude)));
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'harmony-search-host-'));
  try {
    const fixture = path.join(temporary, 'build', 'project');
    const expectations = await createBoundaryFixture(fixture);
    const extension = path.join(temporary, 'extension'), profile = path.join(temporary, 'profile');
    await fs.mkdir(extension, { recursive: true }); await fs.mkdir(path.join(profile, 'User'), { recursive: true });
    await fs.writeFile(path.join(extension, 'package.json'), JSON.stringify({ name: 'harmony-search-benchmark', version: '0.0.0', publisher: 'local-benchmark', engines: { vscode: '^1.85.0' }, main: './extension.js', activationEvents: ['onStartupFinished'] }));
    await fs.writeFile(path.join(extension, 'extension.js'), 'exports.activate = function () {};\n');
    const settings = { 'harmony.analysisEngine': 'typescript', 'task.allowAutomaticTasks': 'off', 'files.autoSave': 'off',
      'workbench.startupEditor': 'none', 'git.enabled': false, 'git.autofetch': false, 'telemetry.telemetryLevel': 'off',
      'extensions.autoCheckUpdates': false, 'extensions.autoUpdate': false, 'typescript.disableAutomaticTypeAcquisition': true };
    await fs.writeFile(path.join(profile, 'User', 'settings.json'), JSON.stringify(settings));
    const workspace = path.join(temporary, 'search.code-workspace');
    await fs.writeFile(workspace, JSON.stringify({ folders: [...projects, fixture].map((directory, index) => ({ name: `${index + 1}-${path.basename(directory)}`, path: directory })), settings }));
    const configuration = path.join(temporary, 'configuration.json');
    const hostOutput = path.join(temporary, 'host-result.json');
    await fs.writeFile(configuration, JSON.stringify({ projects, fixture, expectations, iterations, warmup,
      legacyPatterns: before.patterns, unionPattern: after.union, exclude: before.exclude, resourcePatterns, output: hostOutput }));
    const tests = path.join(temporary, 'searchBenchmark.cjs');
    await build({ entryPoints: [path.join(root, 'test/e2e/searchBenchmark.ts')], outfile: tests, bundle: true, platform: 'node', format: 'cjs', target: 'node18', external: ['vscode'] });
    try {
      await runTests({ vscodeExecutablePath: executable, extensionDevelopmentPath: extension, extensionTestsPath: tests,
        launchArgs: [workspace, '--disable-extensions', `--user-data-dir=${profile}`, `--extensions-dir=${path.join(temporary, 'extensions')}`],
        extensionTestsEnv: { HARMONY_SEARCH_HOST_CONFIG: configuration },
      });
    } catch (error) {
      const failure = await fs.readFile(`${hostOutput}.error.txt`, 'utf8').catch(() => undefined);
      if (failure) console.error(failure);
      throw error;
    }
    const report = JSON.parse(await fs.readFile(hostOutput, 'utf8'));
    const final = await Promise.all(projects.map(project => fingerprint(project, before.patterns, before.exclude)));
    report.originalProjectsUnchanged = JSON.stringify(original) === JSON.stringify(final);
    report.inputFingerprints = projects.map((project, index) => ({ project, before: original[index], after: final[index] }));
    report.strategyCodeHashes = { before: before.codeHashes ?? null, after: after.codeHashes };
    report.sourceRoot = sourceRoot; report.baselineRoot = baselineRoot || null;
    await fs.writeFile(output, JSON.stringify(report, null, 2) + '\n');
    if (!report.originalProjectsUnchanged) throw new Error(`Original inputs changed during the benchmark; discard measurements: ${output}`);
    console.log(`Search benchmark report: ${output}`);
  } finally { await fs.rm(temporary, { recursive: true, force: true }); }
}

main().catch(error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
