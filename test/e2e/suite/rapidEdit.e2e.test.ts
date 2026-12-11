import * as assert from 'assert';
import * as vscode from 'vscode';
import { replaceDocument, waitForDiagnostics, withArkTsDocument } from './documentFixture';

const EXTENSION_ID = 'corn12138.harmony-dev-tools';
const BAD_CODE = '@Component\nstruct Example {\n  @State x: any = 1;\n  build() { Column() {} }\n}';
const GOOD_CODE = '@Component\nstruct Example {\n  @State x: number = 1;\n  build() { Column() {} }\n}';

suite('E2E: Rapid Edit Stress', () => {
  setup(async () => {
    const extension = vscode.extensions.getExtension(EXTENSION_ID)!;
    if (!extension.isActive) await extension.activate();
  });

  test('20 rapid edits do not crash the extension host', async () => {
    await withArkTsDocument(BAD_CODE, async document => {
      const initial = await waitForDiagnostics(document.uri, diagnostics => diagnostics.some(diagnostic => diagnostic.code === 'arkts-no-any'));
      const originalLine = initial.find(diagnostic => diagnostic.code === 'arkts-no-any')!.range.start.line;
      const version = document.version;
      const inserted: string[] = [];
      for (let index = 0; index < 20; index++) {
        const line = `// rapid edit ${index}\n`;
        const edit = new vscode.WorkspaceEdit();
        edit.insert(document.uri, new vscode.Position(0, 0), line);
        assert.ok(await vscode.workspace.applyEdit(edit), `Edit ${index + 1} must be accepted`);
        inserted.unshift(line);
      }
      assert.strictEqual(document.getText(), inserted.join('') + BAD_CODE);
      assert.strictEqual(document.version, version + 20);
      // The shifted location proves these diagnostics describe the final edit,
      // rather than accepting the still-visible diagnostics from the original text.
      const diagnostics = await waitForDiagnostics(document.uri, items => items.some(item =>
        item.code === 'arkts-no-any' && item.range.start.line === originalLine + 20));
      assert.ok(diagnostics.length > 0, 'Diagnostics should still report after rapid edits');
    });
  }).timeout(20000);

  test('Large generated file (2000 lines) completes diagnostics within timeout', async () => {
    const lines = ["import router from '@ohos.router';", '@Entry', '@Component', 'struct LargePage {', '  @State data: any = null;'];
    while (lines.length < 1994) lines.push(`  // generated line ${lines.length}`);
    lines.push('  build() {', '    Column() {', '      ForEach([1,2,3], (n: number) => { Text(String(n)) })', '    }', '  }', '}');
    const start = Date.now();
    await withArkTsDocument(lines.join('\n'), async document => {
      assert.strictEqual(document.lineCount, 2000);
      const diagnostics = await waitForDiagnostics(document.uri, items => items.some(item => item.code === 'arkts-no-any'), 10000);
      const elapsed = Date.now() - start;
      assert.ok(diagnostics.length > 0, 'Large file should still produce diagnostics');
      assert.ok(elapsed < 10000, `Diagnostics on 2000-line file took ${elapsed}ms (target < 10s)`);
    });
  }).timeout(20000);

  test('Replacing entire document content does not orphan old diagnostics', async () => {
    await withArkTsDocument(BAD_CODE, async document => {
      const before = await waitForDiagnostics(document.uri, diagnostics => diagnostics.some(item => item.code === 'arkts-no-any'));
      assert.ok(before.some(item => item.code === 'arkts-no-any'), 'Bad code should produce arkts-no-any');
      await replaceDocument(document, GOOD_CODE);
      const after = await waitForDiagnostics(document.uri, diagnostics => diagnostics.every(item => item.code !== 'arkts-no-any'));
      assert.strictEqual(document.getText(), GOOD_CODE);
      assert.strictEqual(after.filter(item => item.code === 'arkts-no-any').length, 0, 'After fix, arkts-no-any should disappear');
    });
  }).timeout(20000);
});
