import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { analyzeRouterImports } from '../src/upgrade/analyzer';
import { AnalysisSession } from '../src/upgrade/analysisSession';
import { join } from 'node:path';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { buildSync } from 'esbuild';
const output = mkdtempSync(join(tmpdir(), 'harmony-advisor-test-'));
const workerPath = join(output, 'worker.js');
beforeAll(() => { buildSync({ entryPoints: ['src/upgrade/worker.ts'], outfile: workerPath, bundle: true, platform: 'node', format: 'cjs' }); });
afterAll(() => rmSync(output, { recursive: true, force: true }));

describe('read-only import evidence', () => {
  it('recognizes aliases and multiline imports without depending on local names', () => {
    expect(analyzeRouterImports("import legacyRouter\n from '@ohos.router';\n@Component struct Page {}"))
      .toEqual([{ line: 2, offset: 26 }]);
  });
  it.each([
    "// import router from '@ohos.router';",
    "/* import router from '@ohos.router'; */",
    'const example = "import router from \'@ohos.router\';";',
    "const example = `import router from '@ohos.router';`;",
    "const router = { back() {} }; router.back();",
    "import router from '@ohos.router",
    "const load = import('@ohos.router');",
    "export { default } from '@ohos.router';",
    "import router from './router';",
    "this.getUIContext().getRouter().back();",
  ])('ignores text or unrelated symbols: %s', text => {
    expect(analyzeRouterImports(text)).toEqual([]);
  });
});

describe('packaged analysis worker', () => {
  it('analyzes off-thread and terminates cleanly', async () => {
    const session = new AnalysisSession(workerPath);
    try {
      expect(await session.analyze("import r from '@ohos.router';")).toHaveLength(1);
      expect(await session.analyze('const router = {};')).toEqual([]);
    } finally { session.dispose(); }
    await expect(session.analyze('')).rejects.toThrow();
  });
  it('settles pending work on cancellation', async () => {
    const session = new AnalysisSession(workerPath);
    const pending = session.analyze(' '.repeat(1000000));
    session.dispose();
    await expect(pending).rejects.toThrow('cancelled');
  });
  it('terminates a worker that never responds instead of leaving the scan running', async () => {
    const hangingPath = join(output, 'hanging.js');
    writeFileSync(hangingPath, "require('node:worker_threads').parentPort.on('message', () => {});");
    const session = new AnalysisSession(hangingPath, 30);
    try {
      await expect(session.analyze('code')).rejects.toThrow('timed out');
      expect(session.cancelled).toBe(true);
    } finally { session.dispose(); }
  });

});
