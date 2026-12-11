import * as assert from 'assert';
import * as vscode from 'vscode';
import { replaceDocument, waitForDiagnostics, withArkTsDocument } from './documentFixture';

const EXTENSION_ID = 'corn12138.harmony-dev-tools';
const GOOD_CODE = '@Entry\n@Component\nstruct Example {\n  @State x: number = 1;\n  build() { Column() { Text(String(this.x)) } }\n}';
const BAD_CODE = '@Entry\n@Component\nstruct Example {\n  @State x: any = 1;\n  build() { console.log("bad"); }\n}';

suite('E2E: Extreme Stress Testing', () => {
  setup(async () => {
    const extension = vscode.extensions.getExtension(EXTENSION_ID)!;
    if (!extension.isActive) await extension.activate();
  });

  test('Massive Concurrent Edits (100 rapid inserts)', async () => {
    await withArkTsDocument(GOOD_CODE, async document => {
      const version = document.version;
      const inserted: string[] = [];
      for (let index = 0; index < 100; index++) {
        const line = `// spam edit ${index}\n`;
        const edit = new vscode.WorkspaceEdit();
        edit.insert(document.uri, new vscode.Position(0, 0), line);
        assert.ok(await vscode.workspace.applyEdit(edit), `Edit ${index + 1} must be accepted`);
        inserted.unshift(line);
      }
      assert.strictEqual(document.version, version + 100);
      assert.strictEqual(document.getText(), inserted.join('') + GOOD_CODE);
      const hovers = await vscode.commands.executeCommand<vscode.Hover[]>(
        'vscode.executeHoverProvider', document.uri, new vscode.Position(100, 1));
      assert.ok(hovers?.some(hover => hover.contents.length > 0), 'The language provider must respond after all edits');
      assert.ok(vscode.extensions.getExtension(EXTENSION_ID)?.isActive);
    });
  }).timeout(30000);

  test('Diagnostic Thrashing (Flip 50 times between bad and good state)', async () => {
    await withArkTsDocument(GOOD_CODE, async document => {
      for (let index = 0; index < 50; index++) {
        await replaceDocument(document, index % 2 === 0 ? BAD_CODE : GOOD_CODE);
        if (index === 0) {
          await waitForDiagnostics(document.uri, diagnostics => diagnostics.some(item => item.code === 'arkts-no-any'));
        }
      }
      const diagnostics = await waitForDiagnostics(document.uri, items => items.every(item =>
        item.code !== 'arkts-no-any' && item.code !== 'arkts-build-heavy'));
      assert.strictEqual(document.getText(), GOOD_CODE);
      assert.ok(Array.isArray(diagnostics), 'The final document must still receive diagnostics');
      assert.ok(vscode.extensions.getExtension(EXTENSION_ID)?.isActive);
    });
  }).timeout(30000);

  test('Completion and Hover Bombardment (100 simultaneous requests)', async () => {
    await withArkTsDocument(GOOD_CODE, async document => {
      const requests = Array.from({ length: 50 }, () => Promise.all([
        vscode.commands.executeCommand<vscode.Hover[]>('vscode.executeHoverProvider', document.uri, new vscode.Position(0, 1)),
        vscode.commands.executeCommand<vscode.CompletionList>('vscode.executeCompletionItemProvider', document.uri, new vscode.Position(0, 1)),
      ]));
      const results = await Promise.all(requests);
      assert.strictEqual(results.length, 50);
      for (const [hovers, completions] of results) {
        assert.ok(hovers?.some(hover => hover.contents.length > 0), 'Each hover request must return documentation');
        assert.ok(completions?.items.length, 'Each completion request must return items');
      }
    });
  }).timeout(30000);

  test('Extreme File Size (10,000 lines of complex ArkTS)', async () => {
    const lines = ["import router from '@ohos.router';", '@Entry', '@Component', 'struct MonsterPage {'];
    for (let index = 0; index < 2000; index++) lines.push(`  @State var${index}: any = ${index};`);
    while (lines.length < 7995) lines.push(`  // generated line ${lines.length}`);
    lines.push('  build() {', '    Column() {');
    for (let index = 0; index < 1000; index++) {
      lines.push(`      console.log('heavy ${index}');`, '      ForEach([1], () => { Text("t") })');
    }
    lines.push('    }', '  }', '}');
    await withArkTsDocument(lines.join('\n'), async document => {
      assert.strictEqual(document.lineCount, 10000);
      const diagnostics = await waitForDiagnostics(document.uri, items => items.length > 100, 10000);
      assert.ok(diagnostics.some(item => item.code === 'arkts-no-any'), 'The large file must receive type diagnostics');
      assert.ok(diagnostics.some(item => item.code === 'arkts-build-heavy'), 'The large file must receive build diagnostics');
      assert.ok(vscode.extensions.getExtension(EXTENSION_ID)?.isActive, 'Extension active after monster file parsing');
    });
  }).timeout(45000);
});
