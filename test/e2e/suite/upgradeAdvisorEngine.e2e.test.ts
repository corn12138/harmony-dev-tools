import * as assert from 'assert';
import * as path from 'path';
import * as vscode from 'vscode';
import { AnalysisSession } from '../../../src/upgrade/analysisSession';
import { NativeUpgradeAnalysisSession } from '../../../src/upgrade/nativeAnalysisSession';

// Exercises the advisor's per-scan analyzers inside the real extension host:
// the packaged worker, the bundled native core and the engine opt-in gate.
suite('E2E: Upgrade Advisor Analysis Engine', () => {
  const extension = () => vscode.extensions.getExtension('corn12138.harmony-dev-tools')!;
  const allowed = () => vscode.workspace.isTrusted
    && vscode.workspace.getConfiguration('harmony').get<string>('analysisEngine', 'typescript') === 'auto';
  const sources = [
    "import router from '@ohos.router';\nimport { a } from './a';\n",
    "// header\r\nimport { a } from './a';\r\nimport router from \"@ohos.router\";\r\n@Entry @Component struct P { build() {} }\n",
    "import router from '@ohos.router';\nimport x from '\\u0040ohos.router';\n", // escape: whole-document fallback
    "@Entry @Component struct P { build() {} }\nimport router from '@ohos.router';\n", // late import: fallback
    "import router from '@ohos.rout", // incomplete while typing
    "const router = { pushUrl() {} };\nrouter.pushUrl();\n",
  ];

  test('native session matches the TypeScript worker per document, including fallback and unsaved text', async function () {
    this.timeout(60000);
    await extension().activate();
    const workerPath = path.join(extension().extensionPath, 'dist', 'upgrade', 'worker.js');
    const unsaved = await vscode.workspace.openTextDocument({ language: 'plaintext', content: sources[1] + 'import r2 from "@ohos.router";\n' });
    const texts = [...sources, unsaved.getText()];
    const typescript = new AnalysisSession(workerPath);
    const native = new NativeUpgradeAnalysisSession(workerPath, { extensionPath: extension().extensionPath, canUseNative: allowed });
    const backends: string[] = [];
    try {
      for (const text of texts) {
        const expected = await typescript.analyze(text);
        const actual = await native.analyze(text);
        backends.push(native.lastOperationBackend!);
        assert.deepStrictEqual(actual.map(({ line, offset }) => ({ line, offset })), expected.map(({ line, offset }) => ({ line, offset })), text);
      }
    } finally { typescript.dispose(); native.dispose(); }
    assert.strictEqual(unsaved.isDirty || unsaved.isUntitled, true);
    if (allowed()) {
      assert.strictEqual(backends[0], 'rust', 'Trusted auto workspaces use the bundled core for supported imports.');
      assert.strictEqual(backends[2], 'typescript', 'Escaped module literals fall back to the TypeScript worker.');
      assert.strictEqual(backends[3], 'typescript', 'Late imports fall back to the TypeScript worker.');
    } else {
      assert.ok(backends.every(backend => backend === 'typescript'), 'Default TypeScript mode must not use the native core.');
    }
  });

  test('cancellation settles a pending analysis and refuses later work', async function () {
    this.timeout(60000);
    await extension().activate();
    const workerPath = path.join(extension().extensionPath, 'dist', 'upgrade', 'worker.js');
    const native = new NativeUpgradeAnalysisSession(workerPath, { extensionPath: extension().extensionPath, canUseNative: allowed });
    // A fallback document keeps the request pending in the worker while it is disposed.
    const pending = native.analyze(sources[3].repeat(2000));
    native.dispose();
    await assert.rejects(pending);
    await assert.rejects(native.analyze(sources[0]));
    assert.strictEqual(native.cancelled, true);
  });
});
