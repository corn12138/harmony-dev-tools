import * as vscode from 'vscode';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';

interface Configuration {
  projects: string[]; fixture: string; iterations: number; warmup: number; legacyPatterns: string[];
  unionPattern: string; exclude: string; resourcePatterns: string[]; output: string;
  expectations: { projectIncluded: string[]; projectExcluded: string[]; collisionWinners: Record<string, string> };
}
interface SearchSample { elapsedMs: number; calls: number; results: vscode.Uri[][] }
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const relative = (root: string, uri: vscode.Uri) => path.relative(root, uri.fsPath).replace(/\\/g, '/');
const sequence = (root: string, uris: vscode.Uri[]) => uris.map(uri => relative(root, uri));
const normalized = (root: string, uris: vscode.Uri[]) => [...new Set(sequence(root, uris))].sort();

async function query(root: string, pattern: string, exclude: string) {
  return vscode.workspace.findFiles(new vscode.RelativePattern(vscode.Uri.file(root), pattern), exclude);
}
async function legacyProject(root: string, config: Configuration): Promise<SearchSample> {
  const start = performance.now(), results: vscode.Uri[][] = [];
  for (const pattern of config.legacyPatterns) results.push(await query(root, pattern, config.exclude));
  return { elapsedMs: performance.now() - start, calls: config.legacyPatterns.length, results };
}
async function unionProject(root: string, config: Configuration): Promise<SearchSample> {
  const start = performance.now(), results = [await query(root, config.unionPattern, config.exclude)];
  return { elapsedMs: performance.now() - start, calls: 1, results };
}
async function legacyResources(root: string, config: Configuration): Promise<SearchSample> {
  const start = performance.now(), results: vscode.Uri[][] = [];
  for (const pattern of config.resourcePatterns) results.push(await query(root, pattern, config.exclude));
  return { elapsedMs: performance.now() - start, calls: config.resourcePatterns.length, results };
}
async function concurrentResources(root: string, config: Configuration): Promise<SearchSample> {
  const start = performance.now();
  // Keep the production strategy's positional groups and wait for every query,
  // even if one fails; completion order cannot become resource precedence.
  const settled = await Promise.allSettled(config.resourcePatterns.map(pattern => query(root, pattern, config.exclude)));
  const results = settled.map(result => { if (result.status === 'rejected') throw result.reason; return result.value; });
  return { elapsedMs: performance.now() - start, calls: config.resourcePatterns.length, results };
}
function summaries(samples: SearchSample[]) {
  const sorted = samples.map(sample => sample.elapsedMs).sort((a, b) => a - b);
  return { samples: samples.length, p50Ms: Number(sorted[Math.floor(sorted.length / 2)].toFixed(3)),
    p95Ms: Number(sorted[Math.ceil(sorted.length * .95) - 1].toFixed(3)), callsPerSample: samples[0].calls,
    rawMs: samples.map(sample => sample.elapsedMs) };
}
function compareProject(root: string, before: SearchSample, after: SearchSample) {
  const expected = normalized(root, before.results.flat()), actual = normalized(root, after.results.flat());
  assert.deepEqual(actual, expected, `Project search set differs for ${root}`);
  return { uniqueFiles: actual.length, legacyReturnedFiles: before.results.flat().length,
    unionReturnedFiles: after.results.flat().length, setHash: digest(actual) };
}
function compareResources(root: string, before: SearchSample, after: SearchSample) {
  assert.equal(before.results.length, 3); assert.equal(after.results.length, 3);
  const groups = ['element', 'media', 'profile'];
  const expected = before.results.map(uris => normalized(root, uris));
  const actual = after.results.map(uris => normalized(root, uris));
  assert.deepEqual(actual, expected, `Resource category sets differ for ${root}`);
  const legacyOrderHashes = before.results.map(uris => digest(sequence(root, uris)));
  const concurrentOrderHashes = after.results.map(uris => digest(sequence(root, uris)));
  return { groups, groupSizes: actual.map(files => files.length), groupSetHashes: actual.map(digest),
    exactOrderEqual: legacyOrderHashes.every((hash, index) => hash === concurrentOrderHashes[index]),
    legacyOrderHashes, concurrentOrderHashes };
}
async function replayResourceWinners(root: string, groups: vscode.Uri[][]) {
  const winners = new Map<string, string>();
  for (const uri of groups[0]) {
    const type = path.basename(uri.fsPath, '.json');
    const parsed = JSON.parse(Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8'));
    for (const entry of parsed[type] ?? []) winners.set(`app.${type}.${entry.name}`, relative(root, uri));
  }
  for (const [group, type] of [[1, 'media'], [2, 'profile']] as const) {
    for (const uri of groups[group]) winners.set(`app.${type}.${path.basename(uri.fsPath, path.extname(uri.fsPath))}`, relative(root, uri));
  }
  return Object.fromEntries(winners);
}
async function validateFixture(config: Configuration) {
  const before = await legacyProject(config.fixture, config), after = await unionProject(config.fixture, config);
  const equivalence = compareProject(config.fixture, before, after);
  assert.deepEqual(normalized(config.fixture, before.results.flat()), [...config.expectations.projectIncluded].sort());
  for (const unexpected of config.expectations.projectExcluded) assert.ok(!normalized(config.fixture, after.results.flat()).includes(unexpected));
  const oldResources = await legacyResources(config.fixture, config), newResources = await concurrentResources(config.fixture, config);
  const resourceEquivalence = compareResources(config.fixture, oldResources, newResources);
  const oldWinners = await replayResourceWinners(config.fixture, oldResources.results);
  const newWinners = await replayResourceWinners(config.fixture, newResources.results);
  for (const [key, winner] of Object.entries(config.expectations.collisionWinners)) {
    assert.equal(oldWinners[key], winner); assert.equal(newWinners[key], winner);
  }
  return { passed: true, project: equivalence, resource: resourceEquivalence,
    covered: ['root-only alternatives', 'nested module paths', 'Unicode/comma filenames', 'dot directories', 'all five excluded directories',
      'workspace located below a build directory', 'overlapping project patterns', 'element/media/profile collision precedence'] };
}
async function benchmarkProject(root: string, config: Configuration) {
  const snapshots: ReturnType<typeof compareProject>[] = [], resourceSnapshots: ReturnType<typeof compareResources>[] = [];
  const projectSamples = { legacy: [] as SearchSample[], union: [] as SearchSample[] };
  const resourceSamples = { legacy: [] as SearchSample[], concurrent: [] as SearchSample[] };
  for (let warm = 0; warm < config.warmup; warm++) {
    if (warm % 2) { await unionProject(root, config); await legacyProject(root, config); }
    else { await legacyProject(root, config); await unionProject(root, config); }
    await legacyResources(root, config); await concurrentResources(root, config);
  }
  for (let index = 0; index < config.iterations; index++) {
    let legacy: SearchSample, union: SearchSample;
    if (index % 2) { union = await unionProject(root, config); legacy = await legacyProject(root, config); }
    else { legacy = await legacyProject(root, config); union = await unionProject(root, config); }
    snapshots.push(compareProject(root, legacy, union));
    projectSamples.legacy.push(legacy); projectSamples.union.push(union);
  }
  const repeatedLegacy = [await legacyResources(root, config), await legacyResources(root, config)];
  const legacyOrderStable = compareResources(root, repeatedLegacy[0], repeatedLegacy[1]).exactOrderEqual;
  for (let index = 0; index < config.iterations; index++) {
    let legacy: SearchSample, concurrent: SearchSample;
    if (index % 2) { concurrent = await concurrentResources(root, config); legacy = await legacyResources(root, config); }
    else { legacy = await legacyResources(root, config); concurrent = await concurrentResources(root, config); }
    resourceSnapshots.push(compareResources(root, legacy, concurrent));
    resourceSamples.legacy.push(legacy); resourceSamples.concurrent.push(concurrent);
  }
  assert.equal(new Set(snapshots.map(snapshot => snapshot.setHash)).size, 1, 'Project result set changed during sampling.');
  assert.equal(new Set(resourceSnapshots.map(snapshot => digest(snapshot.groupSetHashes))).size, 1, 'Resource result sets changed during sampling.');
  return { project: root,
    projectSearch: { legacy: summaries(projectSamples.legacy), union: summaries(projectSamples.union), setEquivalent: true, ...snapshots[0] },
    resourceSearch: { legacy: summaries(resourceSamples.legacy), concurrent: summaries(resourceSamples.concurrent), categorySetsEquivalent: true,
      categoryPrecedencePreserved: true, categories: ['element', 'media', 'profile'], exactOrderEquivalent: resourceSnapshots.every(snapshot => snapshot.exactOrderEqual),
      exactOrderMismatchPairs: resourceSnapshots.filter(snapshot => !snapshot.exactOrderEqual).length, repeatedLegacyExactOrderStable: legacyOrderStable,
      orderedComparisons: resourceSnapshots } };
}

async function runBenchmark(): Promise<void> {
  const configuration = process.env.HARMONY_SEARCH_HOST_CONFIG;
  if (!configuration) throw new Error('Start this benchmark through scripts/benchmark-search-host.cjs.');
  const config: Configuration = JSON.parse(await fs.readFile(configuration, 'utf8'));
  assert.equal(vscode.workspace.getConfiguration('harmony').get('analysisEngine'), 'typescript');
  assert.ok(!vscode.extensions.getExtension('corn12138.harmony-dev-tools')?.isActive, 'The production extension must not add background indexing to this search benchmark.');
  const report = {
    vscode: vscode.version, node: process.version, platform: `${process.platform}-${process.arch}`, iterations: config.iterations, warmup: config.warmup,
    methodology: { scope: 'Actual VS Code workspace.findFiles search requests in an isolated host with a minimal no-op extension; not full plugin indexing.',
      originalProjects: 'Read-only workspace folders; only search requests and explicit source/element integrity reads. No original file writes.',
      order: 'Alternating legacy/candidate and candidate/legacy for every measured pair. Project search and resource search measured separately.',
      project: 'Nine sequential provider requests versus one union request with identical alternatives and exclusions; compare normalized unique URI sets.',
      resources: 'Exploratory comparison of three sequential queries versus concurrent allSettled queries; keep element/media/profile group positions and compare every group set. This strategy is measured independently and does not establish that production uses concurrent resource discovery.',
      ordering: 'Raw provider URI order is checked separately. Category precedence does not prove stable order within a category; any mismatch is reported explicitly.',
      cache: 'Warm queries after explicit warmup; operating-system and provider caches are not reset.',
      timing: 'Wall time of awaited findFiles calls only. Excludes plugin parsing, native IPC, index publication and renderer work.' },
    patterns: { legacy: config.legacyPatterns, union: config.unionPattern, exclude: config.exclude, resources: config.resourcePatterns },
    fixture: await validateFixture(config), projects: [] as Awaited<ReturnType<typeof benchmarkProject>>[],
  };
  for (const project of config.projects) report.projects.push(await benchmarkProject(project, config));
  await fs.writeFile(config.output, JSON.stringify(report, null, 2) + '\n');
  const changedOrder = report.projects.filter(project => !project.resourceSearch.exactOrderEquivalent);
  if (changedOrder.length) console.warn(`Resource URI order differed in ${changedOrder.length} project(s); inspect orderedComparisons before accepting concurrent resource discovery.`);
  console.log(`Search benchmark completed: ${report.projects.length} projects; set equivalence verified.`);
}

export async function run(): Promise<void> {
  try { await runBenchmark(); }
  catch (error) {
    // Extension-host stderr is not reliably forwarded by every VS Code build.
    const configuration = process.env.HARMONY_SEARCH_HOST_CONFIG;
    if (configuration) {
      const config: Configuration = JSON.parse(await fs.readFile(configuration, 'utf8'));
      await fs.writeFile(`${config.output}.error.txt`, error instanceof Error ? error.stack ?? error.message : String(error));
    }
    throw error;
  }
}
