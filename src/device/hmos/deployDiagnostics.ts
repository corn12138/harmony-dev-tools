// Turns an hm_dev_deploy report into source locations. Pure: file existence is injected for tests.
import * as path from 'node:path';

export interface SourceProblem {
  file: string;
  line: number; // 1-based, as printed by the compiler and the VM
  column: number;
  message: string;
  severity: 'error' | 'warning';
  source: 'build' | 'crash';
  /** Further crash frames inside the project, innermost first. */
  related?: { file: string; line: number; column: number; label: string }[];
}

export interface DeployStep { step: string; ok: boolean; detail: string }

export interface DeployReportShape {
  ok?: boolean;
  steps?: DeployStep[];
  logs?: { errors?: string[]; fault_files?: string[]; fault_stack?: string[] } | null;
}

type Exists = (file: string) => boolean;

/**
 * hvigor prints ArkTS compiler errors in two generations of format:
 *   `Error Message: <msg> At File: /abs/Index.ets:12:7`
 *   `ArkTS:ERROR File: /abs/Index.ets:12:7` followed by the message on the next line.
 */
export function parseBuildProblems(output: string, root: string, exists: Exists): SourceProblem[] {
  const lines = output.split(/\r?\n/);
  const problems: SourceProblem[] = [];
  const seen = new Set<string>();
  const push = (raw: string, line: number, column: number, message: string, severity: SourceProblem['severity']) => {
    const file = resolveSourcePath(raw, root, exists);
    const key = `${file}:${line}:${column}:${message}`;
    if (!file || seen.has(key)) return;
    seen.add(key);
    problems.push({ file, line, column, message: message.trim() || '编译错误', severity, source: 'build' });
  };
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i];
    const modern = /Error Message:\s*(.*?)\s*At File:\s*(.+?):(\d+):(\d+)\s*$/.exec(text);
    if (modern) { push(modern[2], +modern[3], +modern[4], modern[1], 'error'); continue; }
    const legacy = /ArkTS:(ERROR|WARN(?:ING)?)\s+File:\s*(.+?):(\d+):(\d+)/.exec(text);
    if (legacy) {
      const message = (lines[i + 1] ?? '').replace(/^\s*>?\s*/, '');
      push(legacy[2], +legacy[3], +legacy[4], message, legacy[1] === 'ERROR' ? 'error' : 'warning');
    }
  }
  return problems;
}

/**
 * ArkTS crash stacks in faultlog look like
 *   `at onClick (entry/src/main/ets/pages/Index.ets:25:13)` or
 *   `at anonymous entry (entry|entry|1.0.0|src/main/ets/pages/Index.ts:30:5)`.
 * Only frames that resolve to a file in the workspace are kept; SDK and framework frames are dropped.
 */
export function parseCrashProblem(stack: readonly string[], root: string, exists: Exists): SourceProblem | undefined {
  const name = stack.map((l) => /^\s*Error name:\s*(.+)$/.exec(l)?.[1]).find(Boolean);
  const message = stack.map((l) => /^\s*Error message:\s*(.+)$/.exec(l)?.[1]).find(Boolean);
  const frames: { file: string; line: number; column: number; label: string }[] = [];
  for (const text of stack) {
    const frame = /^\s*at\s+(.*?)\s*\(?([^()\s]+?\.e?ts):(\d+):(\d+)\)?\s*$/.exec(text);
    if (!frame) continue;
    const file = resolveSourcePath(frame[2], root, exists);
    if (file) frames.push({ file, line: +frame[3], column: +frame[4], label: frame[1] || '<anonymous>' });
  }
  if (frames.length === 0) return undefined;
  const [top, ...rest] = frames;
  const headline = [name, message].filter(Boolean).join(': ') || '应用崩溃';
  return {
    file: top.file, line: top.line, column: top.column,
    message: `真机运行时崩溃：${headline}（${top.label}）`,
    severity: 'error', source: 'crash',
    ...(rest.length ? { related: rest } : {}),
  };
}

export function resolveSourcePath(raw: string, root: string, exists: Exists): string | undefined {
  // `module|package|version|src/...` is the bytecode record name; the first field is the module dir.
  let rel = raw.trim();
  const record = rel.split('|');
  if (record.length >= 4) rel = path.join(record[0], record[record.length - 1]);
  const candidates = path.isAbsolute(rel) ? [rel] : [path.join(root, rel)];
  // Release stacks may name the transpiled `.ts`; the source the user edits is the `.ets` beside it.
  for (const file of [...candidates]) if (file.endsWith('.ts')) candidates.push(`${file.slice(0, -3)}.ets`);
  return candidates.find((file) => isInside(root, file) && exists(file));
}

function isInside(root: string, file: string): boolean {
  const rel = path.relative(root, file);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export interface CollectOptions {
  bundle: string;
  /** Latest faultlog file seen by the previous deploy; the same name again means no new crash. */
  previousFaultFile?: string;
}

/** hm-core reads the newest file in faultlog/temp, which may belong to another app or an earlier run. */
export function freshFaultFile(report: DeployReportShape, options: CollectOptions): string | undefined {
  const latest = report.logs?.fault_files?.[0];
  if (!latest || latest === options.previousFaultFile || !latest.includes(options.bundle)) return undefined;
  return latest;
}

export function collectDeployProblems(
  report: DeployReportShape, root: string, exists: Exists, options: CollectOptions,
): SourceProblem[] {
  const build = (report.steps ?? []).find((s) => s.step === 'build' && !s.ok);
  const problems = build ? parseBuildProblems(build.detail, root, exists) : [];
  if (freshFaultFile(report, options)) {
    const crash = parseCrashProblem(report.logs?.fault_stack ?? [], root, exists);
    if (crash) problems.push(crash);
  }
  return problems;
}
