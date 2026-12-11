import { existsSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { HybridAnalysisEngine } from '../src/analysis/engine';
import { NativeAnalysisClient, resolveBundledNativePath } from '../src/analysis/nativeClient';
import { TypeScriptAnalysisEngine } from '../src/analysis/typescriptEngine';
import type { AnalysisEngine, ResourceDocument } from '../src/analysis/types';

function percentile(values: number[], q: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return Number(sorted[Math.min(Math.floor(sorted.length * q), sorted.length - 1)].toFixed(3));
}

async function measure(run: () => Promise<unknown>) {
  const start = performance.now();
  const promise = run();
  const synchronousMs = performance.now() - start;
  await promise;
  return { elapsedMs: performance.now() - start, synchronousMs };
}

function summary(samples: Awaited<ReturnType<typeof measure>>[]) {
  // This measures the synchronous call portion only; response decoding also runs
  // in Node, so it must not be described as total event-loop blocking time.
  return { p50Ms: percentile(samples.map(item => item.elapsedMs), .5),
    p95Ms: percentile(samples.map(item => item.elapsedMs), .95),
    synchronousCallP95Ms: percentile(samples.map(item => item.synchronousMs), .95) };
}

async function main() {
  const extensionPath = process.argv[2];
  const observeNative = process.argv[4] === 'observe';
  if (!existsSync(resolveBundledNativePath(extensionPath)!)) throw new Error('Run pnpm build:native first.');
  const paths = Array.from({ length: 10_000 }, (_, index) => `/repo/module${index % 10}/src/main/ets/Page${index}.ets`);
  const documents: ResourceDocument[] = Array.from({ length: 32 }, (_, file) => ({
    id: `${file}`, type: 'string', content: JSON.stringify({ string: Array.from({ length: 200 }, (_, item) => ({
      name: `name_${file}_${item}`, value: `HarmonyOS 资源 ${item} ${'text '.repeat(8)}`,
    })) }),
  }));
  const workloads: Array<{ name: string; run: (engine: AnalysisEngine) => Promise<unknown> }> = [
    { name: 'classify_10000_paths', run: engine => engine.classifyFiles('/repo', paths) },
    { name: 'parse_32_files_6400_resources', run: engine => engine.parseResources(documents) },
  ];
  const results = [];
  for (const workload of workloads) {
    const ts = new TypeScriptAnalysisEngine();
    let collect = false;
    const phases = new Map<string, number[]>();
    const rust = new HybridAnalysisEngine({ extensionPath, canUseNative: () => true,
      createNativeClient: () => new NativeAnalysisClient({ extensionPath, observe: observeNative ? sample => {
        if (!collect) return;
        const values = phases.get(sample.phase) ?? [];
        values.push(sample.durationMs);
        phases.set(sample.phase, values);
      } : undefined }),
    });
    try {
      const cold = await measure(() => workload.run(rust));
      for (let index = 0; index < 3; index++) { await workload.run(ts); await workload.run(rust); }
      const samples = { typescript: [] as Awaited<ReturnType<typeof measure>>[], rust: [] as Awaited<ReturnType<typeof measure>>[] };
      collect = true;
      for (let iteration = 0; iteration < 30; iteration++) {
        // Alternate execution order so runtime warmup and machine load do not
        // systematically favor one engine's entire block of samples.
        for (const backend of iteration % 2 ? ['rust', 'typescript'] as const : ['typescript', 'rust'] as const) {
          samples[backend].push(await measure(() => workload.run(backend === 'rust' ? rust : ts)));
        }
      }
      if (rust.lastOperationBackend !== 'rust') throw new Error('Benchmark fell back instead of measuring Rust.');
      results.push({ workload: workload.name, typescript: summary(samples.typescript), rust: summary(samples.rust),
        rustColdMs: Number(cold.elapsedMs.toFixed(3)),
        nativePhases: Object.fromEntries([...phases].map(([phase, values]) => [phase, {
          samples: values.length, p50Ms: percentile(values, .5), p95Ms: percentile(values, .95),
        }])),
      });
    } finally { ts.dispose(); rust.dispose(); }
  }
  console.log(JSON.stringify({ platform: `${process.platform}-${process.arch}`, node: process.version,
    sourceRoot: process.argv[3], observeNative, iterations: 30, order: 'alternating AB/BA', results,
    note: 'Synthetic workloads; excludes file IO and VS Code. Native phases overlap and must not be summed. Missing phases mean the measured client has no observer.' }, null, 2));
}

main().catch(error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
