import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { glob } from 'glob';
import { AnalysisSession } from '../src/upgrade/analysisSession';
import { NativeUpgradeAnalysisSession, type UpgradeAnalyzer } from '../src/upgrade/nativeAnalysisSession';
import { analyzeRouterImports } from '../src/upgrade/analyzer';
import { scanFiles } from '../src/upgrade/scanService';

type Mode = 'typescript' | 'rust';
interface Sample { elapsedMs: number; firstResultMs: number; analysisMs: number; readMs: number; nativeDocuments: number; fallbackDocuments: number; resultHash: string }
const args = process.argv.slice(2);
const value = (flag: string) => { const i = args.indexOf(flag); return i < 0 ? undefined : args[i + 1]; };
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
function distribution(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  return { p50: sorted[Math.floor(sorted.length / 2)], p95: sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * .95) - 1)] };
}
function summary(samples: Sample[]) {
  return { samples: samples.length, elapsedMs: distribution(samples.map(s => s.elapsedMs)), firstResultMs: distribution(samples.map(s => s.firstResultMs)), analysisMs: distribution(samples.map(s => s.analysisMs)),
    readMs: distribution(samples.map(s => s.readMs)), nativeDocuments: distribution(samples.map(s => s.nativeDocuments)),
    fallbackDocuments: distribution(samples.map(s => s.fallbackDocuments)), resultHashes: [...new Set(samples.map(s => s.resultHash))] };
}
async function main() {
  const projects = args.flatMap((v, i) => v === '--project' && args[i + 1] ? [path.resolve(args[i + 1])] : []);
  const iterations = Number(value('--iterations') ?? 12);
  const coldIterations = Number(value('--cold-iterations') ?? 5);
  const worker = value('--worker')!;
  const extensionPath = value('--extension-root')!;
  const output = value('--output');
  if (!projects.length || !worker || !extensionPath || !Number.isInteger(iterations) || iterations < 2 || iterations > 100 || !Number.isInteger(coldIterations) || coldIterations < 2 || coldIterations > 100) throw new Error('Invalid benchmark arguments.');
  if (output && projects.some(root => { const rel = path.relative(root, path.resolve(output)); return rel === '' || (!rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)); })) throw new Error('Report must be outside source projects.');
  const reports = [];
  for (const project of projects) {
    await fs.access(path.join(project, 'build-profile.json5'));
    const names = (await glob('**/*.ets', { cwd: project, nodir: true, dot: true, follow: false,
      ignore: '**/{node_modules,oh_modules,build,dist,.git,.hvigor}/**' })).sort();
    const files = names.map(name => ({ id: path.join(project, name) }));
    const initial = await Promise.all(files.map(async file => { const bytes = await fs.readFile(file.id); return { name: path.relative(project, file.id), bytes: bytes.length, hash: hash(bytes.toString('utf8')), text: bytes.toString('utf8') }; }));
    const fingerprint = () => hash(JSON.stringify(initial.map(({ text: _text, ...item }) => item)));
    const normalized = (matches: ReturnType<typeof analyzeRouterImports>) => matches.map(({ line, offset }) => ({ line, offset }));
    const golden = new Map(initial.map((file, i) => [files[i].id, normalized(analyzeRouterImports(file.text))]));
    const create = (mode: Mode): UpgradeAnalyzer => mode === 'typescript' ? new AnalysisSession(worker)
      : new NativeUpgradeAnalysisSession(worker, { extensionPath, canUseNative: () => true });
    async function measure(mode: Mode, existing?: UpgradeAnalyzer): Promise<Sample> {
      const scanStart = performance.now();
      const start = scanStart;
      const session = existing ?? create(mode);
      let analysisMs = 0, readMs = 0, nativeDocuments = 0, fallbackDocuments = 0, firstResultMs = -1;
      let current = '';
      try {
        const result = await scanFiles(files, {
          cancelled: () => session.cancelled,
          read: async file => { current = file.id; const start = performance.now(); try {
            const bytes = await fs.readFile(file.id); return bytes.length > 1024 * 1024 ? null : bytes.toString('utf8');
          } finally { readMs += performance.now() - start; } },
          analyze: async text => {
            const start = performance.now();
            const result = await session.analyze(text);
            analysisMs += performance.now() - start;
            if (firstResultMs < 0) firstResultMs = performance.now() - scanStart;
            if (mode === 'rust' && (session as NativeUpgradeAnalysisSession).lastOperationBackend === 'rust') nativeDocuments++;
            else fallbackDocuments++;
            const comparable = normalized(result);
            if (JSON.stringify(comparable) !== JSON.stringify(golden.get(current))) throw new Error('Import result differs from TypeScript oracle.');
            return comparable;
          },
          progress: () => {},
        });
        const elapsedMs = performance.now() - start;
        if (result.issues.length || result.scanned !== files.length) throw new Error('Benchmark did not scan every source file.');
        if (mode === 'rust' && nativeDocuments === 0) throw new Error('No native analysis was exercised.');
        return { elapsedMs, firstResultMs, analysisMs, readMs, nativeDocuments, fallbackDocuments, resultHash: hash(JSON.stringify(result)) };
      } finally { if (!existing) session.dispose(); }
    }
    const cold: Record<Mode, Sample[]> = { typescript: [], rust: [] };
    const warm: Record<Mode, Sample[]> = { typescript: [], rust: [] };
    // Cold includes process startup and lazy fallback worker creation. Warm keeps
    // each mode's own session; all source reads and scan progress steps still run.
    for (let i = 0; i < coldIterations; i++) for (const mode of (i % 2 ? ['rust', 'typescript'] : ['typescript', 'rust']) as Mode[]) cold[mode].push(await measure(mode));
    const sessions = { typescript: create('typescript'), rust: create('rust') };
    try {
      for (let i = 0; i < 3; i++) for (const mode of ['typescript', 'rust'] as Mode[]) await measure(mode, sessions[mode]);
      for (let i = 0; i < iterations; i++) for (const mode of (i % 2 ? ['rust', 'typescript'] : ['typescript', 'rust']) as Mode[]) warm[mode].push(await measure(mode, sessions[mode]));
    } finally { sessions.typescript.dispose(); sessions.rust.dispose(); }
    for (const [i, file] of files.entries()) if (hash((await fs.readFile(file.id)).toString('utf8')) !== initial[i].hash) throw new Error('Source project changed during measurement.');
    const finalNames = (await glob('**/*.ets', { cwd: project, nodir: true, dot: true, follow: false, ignore: '**/{node_modules,oh_modules,build,dist,.git,.hvigor}/**' })).sort();
    if (JSON.stringify(names) !== JSON.stringify(finalNames)) throw new Error('Source inventory changed during measurement.');
    reports.push({ project, files: files.length, bytes: initial.reduce((sum, file) => sum + file.bytes, 0), fingerprint: fingerprint(), sourceUnchanged: true,
      matches: [...golden.values()].reduce((sum, matches) => sum + matches.length, 0),
      cold: { typescript: summary(cold.typescript), rust: summary(cold.rust) }, warm: { typescript: summary(warm.typescript), rust: summary(warm.rust) }, raw: { cold, warm } });
    process.stderr.write(`Completed ${path.basename(project)} (${files.length} source files).\n`);
  }
  const report = { platform: `${process.platform}-${process.arch}`, node: process.version, iterations, coldIterations, loadAverage: os.loadavg(), order: 'Alternating AB/BA',
    methodology: 'Actual .ets files and production scanFiles with real reads, current TypeScript worker vs optional Rust session including unsupported-document worker fallback. No VS Code discovery, webview rendering, disk-cache flushing or file edits. Cold includes fresh process startup (firstResultMs isolates time to the first file result, i.e. startup + first read/IPC); warm is within one manual scan session. Each per-file result checked against existing TypeScript AST oracle. Timing includes equality checks for both modes.', projects: reports };
  const json = JSON.stringify(report, null, 2) + '\n';
  if (output) await fs.writeFile(output, json); else process.stdout.write(json);
}
void main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
