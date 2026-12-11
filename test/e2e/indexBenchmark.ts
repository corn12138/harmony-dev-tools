import * as vscode from 'vscode';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';

type Variant = 'before' | 'after';
type Mode = 'typescript' | 'rust';
interface Configuration {
  project: string; iterations: number; warmup: number; output: string;
  variants: Record<Variant, { bundle: string; extensionRoot: string }>;
}
interface Resource { key: string; type: string; name: string; fileUri: string; value?: unknown }
interface Sample { totalMs: number; trackerMs: number; resourceMs: number; filesHash: string; resources: Resource[]; orderedResourceHash: string; backend: string; label: string }
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function distribution(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  return { p50: Number(sorted[Math.floor(sorted.length / 2)].toFixed(3)),
    p95: Number(sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * .95) - 1)].toFixed(3)) };
}
function summarize(samples: Sample[]) {
  return { samples: samples.length, totalMs: distribution(samples.map(s => s.totalMs)), trackerMs: distribution(samples.map(s => s.trackerMs)),
    resourceMs: distribution(samples.map(s => s.resourceMs)),
    backends: [...new Set(samples.map(s => s.backend))], rawTotalMs: samples.map(s => Number(s.totalMs.toFixed(3))) };
}

/** Production FileTracker and ResourceIndexer from one source tree, each bundle owning its engine singleton. */
class IndexInstance {
  private readonly engine: any;
  private readonly bus: any;
  private readonly tracker: any;
  private readonly resource: any;
  constructor(private readonly module: any, extensionRoot: string, private readonly mode: Mode, root: vscode.Uri, private readonly label: string) {
    this.engine = module.initializeAnalysisEngine({ extensionPath: extensionRoot, canUseNative: () => mode === 'rust' });
    this.bus = new module.HarmonyEventBus();
    this.resource = new module.ResourceIndexer();
    this.tracker = new module.HarmonyProjectFileTracker(root, this.bus);
  }
  async rebuild(): Promise<Sample> {
    const start = performance.now();
    let trackerMs = 0, resourceMs = 0;
    await Promise.all([
      this.tracker.rebuild().then(() => { trackerMs = performance.now() - start; }),
      this.resource.rebuild().then(() => { resourceMs = performance.now() - start; }),
    ]);
    const totalMs = performance.now() - start;
    const resources: Resource[] = this.resource.getAll().map((entry: any) => ({ ...entry, fileUri: entry.fileUri.toString() }));
    const backend = String(this.engine.backend);
    if (this.mode === 'rust') assert.equal(backend, 'rust', 'Rust index benchmark unexpectedly fell back.');
    return { totalMs, trackerMs, resourceMs, filesHash: digest(this.tracker.getIndex()), orderedResourceHash: digest(resources),
      resources: [...resources].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0), backend, label: this.label };
  }
  dispose(): void {
    this.tracker.dispose(); this.resource.dispose(); this.bus.dispose(); this.module.disposeAnalysisEngine();
  }
}

async function runBenchmark(): Promise<void> {
  const configuration = process.env.HARMONY_INDEX_HOST_CONFIG;
  if (!configuration) throw new Error('Start this benchmark through scripts/benchmark-index-host.cjs.');
  const config: Configuration = JSON.parse(await fs.readFile(configuration, 'utf8'));
  assert.ok(!vscode.extensions.getExtension('corn12138.harmony-dev-tools')?.isActive, 'The production extension must not add background indexing to this benchmark.');
  const folders = vscode.workspace.workspaceFolders ?? [];
  assert.equal(folders.length, 1); assert.equal(folders[0].uri.fsPath, config.project);
  const root = folders[0].uri;
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const load = (file: string) => require(file);
  const modules = { before: load(config.variants.before.bundle), after: load(config.variants.after.bundle) };
  const keys = (['before', 'after'] as Variant[]).flatMap(variant => (['typescript', 'rust'] as Mode[]).map(mode => ({ variant, mode })));
  const cold: Record<string, Sample[]> = {}, warm: Record<string, Sample[]> = {};
  const run = async (variant: Variant, mode: Mode) => {
    const instance = new IndexInstance(modules[variant], config.variants[variant].extensionRoot, mode, root, `${variant}.${mode}`);
    try { const first = await instance.rebuild(); const second = await instance.rebuild(); return { first, second }; }
    finally { instance.dispose(); }
  };
  for (let index = 0; index < config.warmup; index++) for (const { variant, mode } of keys) await run(variant, mode);
  for (let index = 0; index < config.iterations; index++) {
    // Rotate the four configurations so no variant always runs first or last.
    const order = keys.map((_, i) => keys[(i + index) % keys.length]);
    for (const { variant, mode } of order) {
      const { first, second } = await run(variant, mode);
      (cold[`${variant}.${mode}`] ??= []).push(first);
      (warm[`${variant}.${mode}`] ??= []).push(second);
    }
  }
  const all = Object.values(cold).concat(Object.values(warm)).flat();
  assert.equal(new Set(all.map(sample => sample.filesHash)).size, 1, 'Project file index differs between source variants, engines or samples.');
  // A key declared by several resource files resolves last-wins in provider URI
  // order, which VS Code does not keep stable (pre-existing in both variants).
  // Such keys are reported per variant; every other entry must match exactly.
  const winners = new Map<string, Set<string>>();
  for (const sample of all) for (const entry of sample.resources) (winners.get(entry.key) ?? winners.set(entry.key, new Set()).get(entry.key)!).add(digest(entry));
  const unstable = new Set([...winners].filter(([, set]) => set.size > 1).map(([key]) => key));
  const normalized = (sample: Sample) => digest(sample.resources.map(entry => unstable.has(entry.key) ? { key: entry.key, type: entry.type, name: entry.name } : entry));
  const hashes = new Set(all.map(normalized));
  assert.equal(hashes.size, 1, 'Resource index differs between source variants, engines or samples beyond order-dependent duplicate keys.');
  const unstableWinners: Record<string, Record<string, Record<string, number>>> = {};
  for (const sample of all) for (const entry of sample.resources) if (unstable.has(entry.key)) {
    const byVariant = (unstableWinners[entry.key] ??= {});
    const counts = (byVariant[sample.label] ??= {});
    counts[entry.fileUri] = (counts[entry.fileUri] ?? 0) + 1;
  }
  const report = {
    vscode: vscode.version, node: process.version, platform: `${process.platform}-${process.arch}`, project: config.project,
    iterations: config.iterations, warmup: config.warmup,
    methodology: {
      scope: 'Production HarmonyProjectFileTracker + ResourceIndexer bundled from the before snapshot and the final checkout, run inside an isolated VS Code host with real workspace.findFiles and workspace.fs reads.',
      cold: 'Fresh engine, event bus, tracker and resource indexer per sample (Rust mode spawns a fresh native process); concurrent tracker and resource rebuild, as at activation.',
      warm: 'Second explicit rebuild on the same instances (forced re-read; incremental caches warm).',
      order: 'Four configurations rotated every iteration; OS/search-provider caches not reset.',
      correctness: 'Tracked-file index must be identical for every sample. Resource entries must be identical except keys declared by several files, whose last-wins winner follows unstable provider URI order in both variants; those winners are reported per variant.',
      exclusions: 'No extension activation, UI, tree rendering or diagnostics.',
    },
    resultHash: [...hashes][0], filesHash: all[0].filesHash, resourceEntries: all[0].resources.length,
    orderDependentDuplicateKeys: unstableWinners,
    distinctResourceEntryOrders: new Set(all.map(sample => sample.orderedResourceHash)).size,
    cold: Object.fromEntries(Object.entries(cold).map(([key, samples]) => [key, summarize(samples)])),
    warm: Object.fromEntries(Object.entries(warm).map(([key, samples]) => [key, summarize(samples)])),
  };
  await fs.writeFile(config.output, JSON.stringify(report, null, 2) + '\n');
  console.log(`Index benchmark completed: ${config.project}`);
}

export async function run(): Promise<void> {
  try { await runBenchmark(); }
  catch (error) {
    const configuration = process.env.HARMONY_INDEX_HOST_CONFIG;
    if (configuration) {
      const config: Configuration = JSON.parse(await fs.readFile(configuration, 'utf8'));
      await fs.writeFile(`${config.output}.error.txt`, error instanceof Error ? error.stack ?? error.message : String(error));
    }
    throw error;
  }
}
