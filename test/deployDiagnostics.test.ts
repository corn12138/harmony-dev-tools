import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  collectDeployProblems, freshFaultFile, parseBuildProblems, parseCrashProblem, resolveSourcePath,
} from '../src/device/hmos/deployDiagnostics';

const root = path.resolve('/work/app');
const index = path.join(root, 'entry/src/main/ets/pages/Index.ets');
const util = path.join(root, 'entry/src/main/ets/common/Util.ets');
const exists = (file: string) => file === index || file === util;

describe('parseBuildProblems', () => {
  it('reads the current hvigor ArkTS format with an absolute path', () => {
    const out = [
      '> hvigor ERROR: Failed :entry:default@CompileArkTS...',
      `1 ERROR: 10605008 ArkTS Compiler Error`,
      `Error Message: Use explicit types instead of "any" (arkts-no-any-unknown) At File: ${index}:12:7`,
    ].join('\n');
    expect(parseBuildProblems(out, root, exists)).toEqual([{
      file: index, line: 12, column: 7, severity: 'error', source: 'build',
      message: 'Use explicit types instead of "any" (arkts-no-any-unknown)',
    }]);
  });

  it('reads the legacy two-line format, warnings included, and drops duplicates', () => {
    const out = [
      `ArkTS:ERROR File: ${index}:3:1`, ` Cannot find name 'foo'.`,
      `ArkTS:ERROR File: ${index}:3:1`, ` Cannot find name 'foo'.`,
      `ArkTS:WARN File: ${util}:8:2`, ` Unused variable.`,
    ].join('\n');
    const problems = parseBuildProblems(out, root, exists);
    expect(problems.map((p) => [p.file, p.line, p.severity, p.message])).toEqual([
      [index, 3, 'error', "Cannot find name 'foo'."],
      [util, 8, 'warning', 'Unused variable.'],
    ]);
  });

  it('ignores files outside the workspace', () => {
    const out = 'Error Message: boom At File: /sdk/ets/api/@ohos.router.d.ts:1:1';
    expect(parseBuildProblems(out, root, () => true)).toEqual([]);
  });
});

describe('parseCrashProblem', () => {
  const stack = [
    'Error name:TypeError',
    'Error message:Cannot read property name of undefined',
    'Stacktrace:',
    '    at render (entry|entry|1.0.0|src/main/ets/common/Util.ts:30:5)',
    '    at onClick (entry/src/main/ets/pages/Index.ets:25:13)',
    '    at anonymous (/system/framework/ark/state_mgmt.abc:1:1)',
  ];

  it('points at the innermost project frame and keeps the rest as related frames', () => {
    expect(parseCrashProblem(stack, root, exists)).toEqual({
      file: util, line: 30, column: 5, severity: 'error', source: 'crash',
      message: '真机运行时崩溃：TypeError: Cannot read property name of undefined（render）',
      related: [{ file: index, line: 25, column: 13, label: 'onClick' }],
    });
  });

  it('returns nothing when no frame belongs to the project', () => {
    expect(parseCrashProblem(stack.slice(0, 3), root, exists)).toBeUndefined();
  });
});

describe('resolveSourcePath', () => {
  it('maps a bytecode record name to the module directory and prefers .ets', () => {
    expect(resolveSourcePath('entry|entry|1.0.0|src/main/ets/common/Util.ts', root, exists)).toBe(util);
  });

  it('refuses paths that escape the workspace', () => {
    expect(resolveSourcePath('../../etc/passwd.ts', root, () => true)).toBeUndefined();
  });
});

describe('collectDeployProblems', () => {
  const crashLogs = {
    fault_files: ['jscrash-com.demo.app-20020-1765330000000'],
    fault_stack: ['Error name:Error', '    at f (entry/src/main/ets/pages/Index.ets:2:1)'],
  };

  it('reports a fresh crash of this app after a successful deploy', () => {
    const problems = collectDeployProblems({ ok: true, steps: [], logs: crashLogs }, root, exists, { bundle: 'com.demo.app' });
    expect(problems.map((p) => p.source)).toEqual(['crash']);
  });

  it('skips a crash that was already seen or belongs to another app', () => {
    const report = { ok: true, steps: [], logs: crashLogs };
    expect(freshFaultFile(report, { bundle: 'com.demo.app', previousFaultFile: crashLogs.fault_files[0] })).toBeUndefined();
    expect(collectDeployProblems(report, root, exists, { bundle: 'com.other' })).toEqual([]);
  });

  it('parses build errors only from the failed build step', () => {
    const report = {
      ok: false,
      steps: [{ step: 'build', ok: false, detail: `Error Message: bad At File: ${index}:1:1` }],
      logs: null,
    };
    expect(collectDeployProblems(report, root, exists, { bundle: 'com.demo.app' })).toHaveLength(1);
  });
});
