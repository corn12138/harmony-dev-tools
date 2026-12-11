import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { glob, minimatch } from 'benchmark-glob';
import { HybridAnalysisEngine } from 'benchmark-source/analysis/engine';
import { NativeAnalysisClient } from 'benchmark-source/analysis/nativeClient';
import { parseResourceDocument, classifyHarmonyFile } from 'benchmark-source/analysis/typescriptEngine';
import { ResourceIndexer } from 'benchmark-source/resource/resourceIndexer';
import { HarmonyProjectFileTracker, summarizeTrackedFiles } from 'benchmark-source/project/fileTracker';
import { HarmonyEventBus } from 'benchmark-source/core/eventBus';

type Mode = 'typescript' | 'rust';
type EventKind = 'changed' | 'created' | 'deleted';
interface Timing { method: string; phase: string; durationMs: number; bytes?: number }
interface Counts {
  findCalls: number; readCalls: number; readBytes: number; searchMs: number; readMs: number;
  analysisCalls: number; analysisDocuments: number; analysisPaths: number; analysisMs: number;
}
interface Sample {
  elapsedMs: number; activeWorkMs: number; eventLoopLagMaxMs: number; nodeRssPeakBytes: number;
  nodeHeapPeakBytes: number; counts: Counts; nativeTiming: Timing[]; resultHash: string;
}
interface Session {
  project: string; mode: Mode; engine: any; resource: any; tracker: any; bus: any; watchers: Watcher[];
  overlay: Map<string, Buffer>; virtual: Set<string>; hidden: Set<string>; counts: Counts;
  collecting: boolean; firstWork?: number; nativeTiming: Timing[];
}
let selected: Session;
let observeNative = false;
const excluded = ['**/{build,.hvigor,oh_modules,node_modules,.git}/**'];
const filePatterns = ['**/*.ets', '**/oh-package.json5', '**/src/main/module.json5', 'AppScope/app.json5',
  'build-profile.json5', 'hvigor/hvigor-config.json5', 'hvigorw', 'hvigorw.bat', '**/src/main/resources/**'];
const resourcePatterns = ['**/resources/base/element/*.json', '**/resources/base/media/*', '**/resources/base/profile/*.json'];
const counts = (): Counts => ({ findCalls: 0, readCalls: 0, readBytes: 0, searchMs: 0, readMs: 0,
  analysisCalls: 0, analysisDocuments: 0, analysisPaths: 0, analysisMs: 0 });
const startWork = (session: Session) => { if (session.collecting && session.firstWork === undefined) session.firstWork = performance.now(); };

export class Uri {
  readonly scheme = 'file';
  readonly path: string;
  constructor(readonly fsPath: string) { this.path = fsPath.replace(/\\/g, '/'); }
  static file(file: string) { return new Uri(path.resolve(file)); }
  static joinPath(base: Uri, ...parts: string[]) { return Uri.file(path.join(base.fsPath, ...parts)); }
  toString() { return pathToFileURL(this.fsPath).toString(); }
}
export class RelativePattern {
  readonly baseUri: Uri;
  constructor(base: Uri | { uri: Uri }, readonly pattern: string) { this.baseUri = 'uri' in base ? base.uri : base; }
}
export class EventEmitter<T = unknown> {
  private listeners = new Set<(value: T) => void>();
  readonly event = (listener: (value: T) => void) => { this.listeners.add(listener); return { dispose: () => this.listeners.delete(listener) }; };
  fire(value: T) { for (const listener of [...this.listeners]) listener(value); }
  dispose() { this.listeners.clear(); }
}
class Watcher {
  private events = { changed: new EventEmitter<Uri>(), created: new EventEmitter<Uri>(), deleted: new EventEmitter<Uri>() };
  readonly onDidChange = this.events.changed.event;
  readonly onDidCreate = this.events.created.event;
  readonly onDidDelete = this.events.deleted.event;
  constructor(readonly pattern: string | RelativePattern) {}
  fire(kind: EventKind, uri: Uri) { this.events[kind].fire(uri); }
  dispose() { Object.values(this.events).forEach(event => event.dispose()); }
}
function scope(pattern: string | RelativePattern, session: Session) {
  return typeof pattern === 'string' ? { root: session.project, pattern } : { root: pattern.baseUri.fsPath, pattern: pattern.pattern };
}
async function discover(session: Session, pattern: string | RelativePattern): Promise<Uri[]> {
  const scoped = scope(pattern, session);
  const names: string[] = await glob(scoped.pattern, { cwd: scoped.root, nodir: true, dot: true, follow: false, ignore: excluded });
  const files = new Set(names.map(name => path.resolve(scoped.root, name)));
  for (const file of session.virtual) {
    const relative = path.relative(scoped.root, file).replace(/\\/g, '/');
    if (!relative.startsWith('../') && minimatch(relative, scoped.pattern, { dot: true })) files.add(file);
  }
  return [...files].filter(file => !session.hidden.has(file)).sort().map(file => Uri.file(file));
}
async function readContent(session: Session, uri: Uri): Promise<Buffer> {
  if (session.hidden.has(uri.fsPath)) throw new Error('Benchmark overlay file deleted.');
  // Existing files still incur a real filesystem read; the overlay changes only
  // returned bytes and never writes project content or metadata.
  const original = session.virtual.has(uri.fsPath) ? undefined : await fs.readFile(uri.fsPath);
  return session.overlay.get(uri.fsPath) ?? original!;
}
export const workspace = {
  get workspaceFolders() { return [{ name: path.basename(selected.project), uri: Uri.file(selected.project), index: 0 }]; },
  isTrusted: true,
  getWorkspaceFolder(uri: Uri) {
    const root = selected.project;
    return uri.fsPath === root || uri.fsPath.startsWith(root + path.sep) ? { name: path.basename(root), uri: Uri.file(root), index: 0 } : undefined;
  },
  async findFiles(pattern: string | RelativePattern) {
    const session = selected; startWork(session); const start = performance.now();
    session.counts.findCalls++;
    try { return await discover(session, pattern); } finally { session.counts.searchMs += performance.now() - start; }
  },
  createFileSystemWatcher(pattern: string | RelativePattern) {
    const watcher = new Watcher(pattern); selected.watchers.push(watcher); return watcher;
  },
  onDidChangeWorkspaceFolders: new EventEmitter().event,
  fs: {
    async readFile(uri: Uri) {
      const session = selected; startWork(session); const start = performance.now(); session.counts.readCalls++;
      try { const content = await readContent(session, uri); session.counts.readBytes += content.byteLength; return content; }
      finally { session.counts.readMs += performance.now() - start; }
    },
    async stat(uri: Uri) {
      const stat = await fs.stat(uri.fsPath);
      return { type: stat.isDirectory() ? 2 : 1, ctime: stat.ctimeMs, mtime: stat.mtimeMs, size: stat.size };
    },
  },
};
export function getBenchmarkEngine() { return selected.engine; }

function createSession(project: string, mode: Mode, extensionRoot: string): Session {
  const session = { project, mode, watchers: [], overlay: new Map(), virtual: new Set(), hidden: new Set(),
    counts: counts(), nativeTiming: [], collecting: false } as unknown as Session;
  selected = session;
  session.engine = new HybridAnalysisEngine({ extensionPath: extensionRoot, canUseNative: () => mode === 'rust',
    createNativeClient: () => new NativeAnalysisClient({ extensionPath: extensionRoot,
      ...(observeNative ? { observe: (sample: Timing) => { if (session.collecting) session.nativeTiming.push(sample); } } : {}),
    }),
  });
  for (const method of ['parseResources', 'classifyFiles']) {
    const original = session.engine[method].bind(session.engine);
    session.engine[method] = async (...args: any[]) => {
      startWork(session); const start = performance.now(); session.counts.analysisCalls++;
      if (method === 'parseResources') session.counts.analysisDocuments += args[0].length;
      else session.counts.analysisPaths += args[1].length;
      try { return await original(...args); } finally { session.counts.analysisMs += performance.now() - start; }
    };
  }
  session.bus = new HarmonyEventBus();
  session.resource = new ResourceIndexer();
  session.tracker = new HarmonyProjectFileTracker(Uri.file(project), session.bus);
  return session;
}
function dispose(session: Session) { selected = session; session.resource.dispose(); session.tracker.dispose(); session.bus.dispose(); session.engine.dispose(); }
function digest(value: unknown) { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }
function currentResult(session: Session) {
  return {
    resources: session.resource.getAll().map((entry: any) => ({ ...entry, fileUri: entry.fileUri.toString() })),
    files: session.tracker.getIndex(),
  };
}
async function oracle(session: Session) {
  const resources = new Map<string, any>();
  for (const uri of await discover(session, resourcePatterns[0])) {
    try {
      const parsed = parseResourceDocument({ id: uri.toString(), type: path.basename(uri.fsPath, '.json'), content: (await readContent(session, uri)).toString('utf8') });
      for (const entry of parsed.entries) resources.set(entry.key, { ...entry, fileUri: uri.toString() });
    } catch { /* Unreadable resources are omitted by the existing indexer. */ }
  }
  for (const [index, type] of [[1, 'media'], [2, 'profile']] as const) {
    for (const uri of await discover(session, resourcePatterns[index])) {
      const name = path.basename(uri.fsPath, path.extname(uri.fsPath));
      const key = `app.${type}.${name}`;
      resources.set(key, { key, type, name, fileUri: uri.toString() });
    }
  }
  const files = [];
  for (const pattern of filePatterns) for (const uri of await discover(session, pattern)) {
    const file = classifyHarmonyFile(session.project, uri.fsPath); if (file) files.push(file);
  }
  return { resources: [...resources.values()], files: summarizeTrackedFiles(session.project, files) };
}
async function validate(session: Session) {
  const actual = digest(currentResult(session));
  if (actual !== digest(await oracle(session))) throw new Error(`Result mismatch: ${session.mode} ${path.basename(session.project)}`);
  if (session.mode === 'rust' && session.engine.backend !== 'rust') throw new Error('Rust benchmark unexpectedly fell back.');
  return actual;
}
async function measure(session: Session, run: () => Promise<void>): Promise<Sample> {
  selected = session; session.counts = counts(); session.nativeTiming = []; session.firstWork = undefined; session.collecting = true;
  let rss = process.memoryUsage().rss, heap = process.memoryUsage().heapUsed, lag = 0;
  let expected = performance.now() + 2;
  const pulse = setInterval(() => {
    const now = performance.now(); lag = Math.max(lag, now - expected); expected = now + 2;
    const memory = process.memoryUsage(); rss = Math.max(rss, memory.rss); heap = Math.max(heap, memory.heapUsed);
  }, 2);
  const start = performance.now();
  let end: number;
  try { await run(); end = performance.now(); await new Promise<void>(resolve => setTimeout(resolve, 2)); }
  finally { clearInterval(pulse); session.collecting = false; }
  const memory = process.memoryUsage(); rss = Math.max(rss, memory.rss); heap = Math.max(heap, memory.heapUsed);
  return { elapsedMs: end! - start, activeWorkMs: end! - (session.firstWork ?? end!), eventLoopLagMaxMs: Math.max(0, lag),
    nodeRssPeakBytes: rss, nodeHeapPeakBytes: heap, counts: session.counts, nativeTiming: session.nativeTiming,
    resultHash: await validate(session) };
}
async function rebuild(session: Session) { await Promise.all([session.resource.rebuild(), session.tracker.rebuild()]); }
function fire(session: Session, kind: EventKind, file: string) {
  const uri = Uri.file(file);
  for (const watcher of session.watchers) {
    const scoped = scope(watcher.pattern, session);
    if (minimatch(path.relative(scoped.root, file).replace(/\\/g, '/'), scoped.pattern, { dot: true })) watcher.fire(kind, uri);
  }
}
function waitForUpdate(register: (callback: () => void) => { dispose(): void }, fireEvent: () => void) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { subscription.dispose(); reject(new Error('Index event was not published.')); }, 10_000);
    const subscription = register(() => { clearTimeout(timer); subscription.dispose(); resolve(); });
    fireEvent();
  });
}
async function resourceEvent(session: Session, kind: EventKind, file: string) {
  await waitForUpdate(callback => session.resource.onDidUpdate(callback), () => fire(session, kind, file));
}
async function allIndexEvent(session: Session, kind: EventKind, file: string) {
  const resource = waitForUpdate(callback => session.resource.onDidUpdate(callback), () => {});
  const project = waitForUpdate(callback => session.bus.on('project:indexUpdated', callback), () => {});
  fire(session, kind, file); await Promise.all([resource, project]);
}
function distribution(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  return { p50: Number(sorted[Math.floor(sorted.length / 2)].toFixed(3)),
    p95: Number(sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * .95) - 1)].toFixed(3)) };
}
function summarize(samples: Sample[]) {
  const phases: Record<string, number[]> = {};
  for (const sample of samples) {
    const totals: Record<string, number> = {};
    for (const item of sample.nativeTiming) { const key = `${item.method}.${item.phase}`; totals[key] = (totals[key] ?? 0) + item.durationMs; }
    for (const [key, total] of Object.entries(totals)) (phases[key] ??= []).push(total);
  }
  return {
    elapsedMs: distribution(samples.map(sample => sample.elapsedMs)), activeWorkMs: distribution(samples.map(sample => sample.activeWorkMs)),
    eventLoopLagMaxMs: distribution(samples.map(sample => sample.eventLoopLagMaxMs)),
    nodeRssPeakBytes: Math.max(...samples.map(sample => sample.nodeRssPeakBytes)),
    nodeHeapPeakBytes: Math.max(...samples.map(sample => sample.nodeHeapPeakBytes)),
    counters: Object.fromEntries(Object.keys(samples[0].counts).map(key => [key, distribution(samples.map(sample => sample.counts[key as keyof Counts]))])),
    nativeTimingSupported: Object.keys(phases).length > 0,
    nativePhaseMs: Object.fromEntries(Object.entries(phases).map(([key, values]) => [key, distribution(values)])),
    resultHashes: [...new Set(samples.map(sample => sample.resultHash))], samples,
  };
}
async function fingerprint(project: string) {
  const paths: string[] = (await glob(['**/*.ets', '**/resources/base/element/*.json'], { cwd: project, nodir: true, dot: true, follow: false, ignore: excluded })).sort();
  const hash = createHash('sha256'); let bytes = 0; let resourceFiles = 0; let resourceBytes = 0;
  for (const relative of paths) {
    const data = await fs.readFile(path.join(project, relative)); bytes += data.byteLength;
    if (relative.endsWith('.json')) { resourceFiles++; resourceBytes += data.byteLength; }
    hash.update(relative); hash.update('\0'); hash.update(data); hash.update('\0');
  }
  return { sourceAndElementFiles: paths.length, sourceAndElementBytes: bytes, elementFiles: resourceFiles, elementBytes: resourceBytes, sha256: hash.digest('hex') };
}
async function benchmark(project: string, extensionRoot: string, iterations: number) {
  await fs.access(path.join(project, 'build-profile.json5'));
  const before = await fingerprint(project);
  const results: Record<string, any> = {};
  const cold: Record<Mode, Sample[]> = { typescript: [], rust: [] };
  for (let index = 0; index < Math.min(iterations, 5); index++) for (const mode of index % 2 ? ['rust', 'typescript'] as const : ['typescript', 'rust'] as const) {
    const session = createSession(project, mode, extensionRoot);
    try { cold[mode].push(await measure(session, () => rebuild(session))); } finally { dispose(session); }
  }
  results.coldStartAndFullIndex = { typescript: summarize(cold.typescript), rust: summarize(cold.rust) };
  for (const scenario of ['forcedFullRebuild', 'resourceContentChange', 'resourceCreateDelete']) {
    const sessions = { typescript: createSession(project, 'typescript', extensionRoot), rust: createSession(project, 'rust', extensionRoot) };
    const samples: Record<Mode, Sample[]> = { typescript: [], rust: [] };
    try {
      for (const mode of ['typescript', 'rust'] as const) { selected = sessions[mode]; await rebuild(sessions[mode]); await validate(sessions[mode]); }
      const element = (await discover(sessions.typescript, resourcePatterns[0]))[0];
      if (!element) throw new Error('Project has no base element JSON to benchmark.');
      const type = path.basename(element.fsPath, '.json');
      const original = await fs.readFile(element.fsPath, 'utf8');
      const parsed = JSON.parse(original);
      if (!Array.isArray(parsed[type])) throw new Error('First resource file has no resource array.');
      const created = path.join(project, '__harmony_benchmark__', 'src/main/resources/base/element/string.json');
      try { await fs.access(created); throw new Error('Benchmark overlay path already exists.'); } catch (error: any) { if (error?.code !== 'ENOENT') throw error; }
      for (let iteration = 0; iteration < iterations; iteration++) {
        for (const mode of iteration % 2 ? ['rust', 'typescript'] as const : ['typescript', 'rust'] as const) {
          const session = sessions[mode]; selected = session;
          if (scenario === 'forcedFullRebuild') samples[mode].push(await measure(session, () => rebuild(session)));
          else if (scenario === 'resourceContentChange') {
            session.overlay.set(element.fsPath, Buffer.from(JSON.stringify({ ...parsed, [type]: [...parsed[type], { name: '__harmony_benchmark__', value: `round_${iteration}` }] })));
            samples[mode].push(await measure(session, () => resourceEvent(session, 'changed', element.fsPath)));
          } else {
            session.virtual.add(created); session.overlay.set(created, Buffer.from('{"string":[{"name":"__harmony_benchmark__","value":"created"}]}'));
            samples[mode].push(await measure(session, () => allIndexEvent(session, 'created', created)));
            session.virtual.delete(created); session.overlay.delete(created);
            samples[mode].push(await measure(session, () => allIndexEvent(session, 'deleted', created)));
          }
        }
        const tsHash = samples.typescript.at(-1)!.resultHash, rustHash = samples.rust.at(-1)!.resultHash;
        if (tsHash !== rustHash) throw new Error(`Cross-engine result mismatch: ${scenario}`);
      }
      results[scenario] = { typescript: summarize(samples.typescript), rust: summarize(samples.rust) };
    } finally { dispose(sessions.typescript); dispose(sessions.rust); }
  }
  const after = await fingerprint(project);
  if (before.sha256 !== after.sha256) throw new Error('Project source changed during benchmark; discard measurements.');
  return { project, inventory: before, sourceUnchanged: true, results };
}
async function main() {
  const args = process.argv.slice(2), projects: string[] = [];
  observeNative = args.includes('--observe-native');
  const option = (name: string, fallback: string) => { const index = args.indexOf(name); return index < 0 ? fallback : args[index + 1]; };
  for (let index = 0; index < args.length; index++) if (args[index] === '--project') projects.push(path.resolve(args[++index]));
  if (!projects.length) throw new Error('Supply at least one --project pointing to an existing HarmonyOS app.');
  const extensionRoot = path.resolve(option('--extension-root', process.cwd()));
  const destination = option('--output', '');
  if (destination && projects.some(project => {
    const relative = path.relative(project, path.resolve(destination));
    return relative === '' || (!relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
  })) throw new Error('Write benchmark reports outside the measured project directories.');
  const iterations = Number(option('--iterations', '10'));
  if (!Number.isSafeInteger(iterations) || iterations < 2 || iterations > 100) throw new Error('--iterations must be 2..100.');
  const report = {
    label: option('--label', 'current'), sourceRoot: path.resolve(option('--source-root', process.cwd())), extensionRoot,
    node: process.version, platform: `${process.platform}-${process.arch}`, iterations, observeNative,
    methodology: {
      scope: 'Production ResourceIndexer/FileTracker and analysis engines with a Node filesystem/watch adapter; not a VS Code host benchmark.',
      ordering: 'Alternating TS/Rust and Rust/TS for each sample; distinct engine/index caches per backend.',
      filesystem: 'Actual glob discovery and file reads; OS file cache is not flushed. Cold means fresh indexers and Rust process, not cold disk.',
      changes: 'Resource edits and create/delete are in-memory overlays; original project files are never written.',
      activeWork: 'From first observed filesystem/analysis call to index publication; excludes the preceding debounce wait, not a CPU-only metric.',
      memory: 'Node RSS/heap sampled every 2ms and at operation boundaries in one process; excludes native child RSS and does not attribute shared heap precisely.',
      timing: 'Observer phase spans can overlap. Response wait includes native computation, pipes and scheduling; do not add all spans.',
      observer: 'Disabled for primary comparisons by default. Use --observe-native only for separate phase diagnostics; older clients may not support it.',
      correctness: 'Each sample checked against an independent full-discovery TypeScript oracle; resource/source fingerprint checked before and after.',
    },
    projects: [] as any[],
  };
  for (const project of projects) {
    process.stderr.write(`Benchmarking ${path.basename(project)} (${project})\n`);
    report.projects.push(await benchmark(project, extensionRoot, iterations));
  }
  const output = JSON.stringify(report, null, 2);
  if (destination) { await fs.writeFile(path.resolve(destination), output + '\n'); console.log(`Benchmark report: ${path.resolve(destination)}`); }
  else console.log(output);
}
if (process.env.HARMONY_PROJECT_BENCHMARK === '1') main().catch(error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
