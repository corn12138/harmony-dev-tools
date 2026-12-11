import * as assert from 'assert';
import * as vscode from 'vscode';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { showTestDocument } from './documentFixture';

const EXTENSION_ID = 'corn12138.harmony-dev-tools';
const FIXTURE_ROOT = path.resolve(__dirname, '../../../../test/fixtures/demo-project');

async function ensureActivated(): Promise<void> {
  const ext = vscode.extensions.getExtension(EXTENSION_ID)!;
  if (!ext.isActive) await ext.activate();
}

async function withCangjieDocument(
  text: string,
  run: (document: vscode.TextDocument) => Promise<void>,
): Promise<void> {
  const directory = vscode.Uri.file(path.join(FIXTURE_ROOT, 'entry/src/main/cangjie', `stress-${randomUUID()}`));
  const uri = vscode.Uri.joinPath(directory, 'Fixture.cj');
  let document: vscode.TextDocument | undefined;
  await vscode.workspace.fs.createDirectory(directory);
  try {
    await vscode.workspace.fs.writeFile(uri, Buffer.from(text));
    document = await vscode.workspace.openTextDocument(uri);
    document = await vscode.languages.setTextDocumentLanguage(document, 'cangjie');
    await showTestDocument(document);
    assert.strictEqual(document.languageId, 'cangjie');
    await run(document);
  } finally {
    // Only this generated document may be saved/closed. A different editor can
    // become active while asynchronous work finishes, including after a timeout.
    if (document && !document.isClosed && document.isDirty) {
      assert.ok(await document.save(), 'The temporary Cangjie document must save before cleanup');
    }
    const tabs = vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(tab =>
      tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === uri.toString());
    if (tabs.length) assert.ok(await vscode.window.tabGroups.close(tabs, true), 'Temporary tabs must close');
    await vscode.workspace.fs.delete(directory, { recursive: true });
  }
}

suite('E2E: Cangjie Extreme Stress', () => {
  setup(async () => {
    await ensureActivated();
  });

  test('Massive Concurrent Edits on Cangjie file do not crash extension', async () => {
    await withCangjieDocument('main() {\n}\n', async doc => {
      const initialVersion = doc.version;
      const inserted: string[] = [];
      for (let i = 0; i < 100; i++) {
        const line = `  let concurrent_var_${i} = spawn { println("extreme stress ${i}") }\n`;
        const edit = new vscode.WorkspaceEdit();
        edit.insert(doc.uri, new vscode.Position(1, 0), line);
        assert.ok(await vscode.workspace.applyEdit(edit), `Edit ${i + 1} must be accepted`);
        inserted.unshift(line);
      }
      assert.strictEqual(doc.getText(), `main() {\n${inserted.join('')}}\n`);
      assert.strictEqual(doc.version, initialVersion + 100);
      // A completed provider request observes responsiveness without an arbitrary
      // stabilization delay, which does not establish any Cangjie provider state.
      await vscode.commands.executeCommand('vscode.executeCompletionItemProvider', doc.uri, new vscode.Position(0, 4));
      assert.ok(vscode.extensions.getExtension(EXTENSION_ID)?.isActive);
    });
  }).timeout(20000);

  test('Cangjie Snippet Bombardment (100 simultaneous requests)', async () => {
    await withCangjieDocument('mai', async doc => {
      const promises = Array.from({ length: 100 }, () => Promise.resolve(
        vscode.commands.executeCommand<vscode.CompletionList>(
          'vscode.executeCompletionItemProvider',
          doc.uri,
          new vscode.Position(0, 3),
        )));
      const results = await Promise.all(promises);
      assert.strictEqual(results.length, 100);
      assert.ok(results.every(result => result?.items.some(item => item.kind === vscode.CompletionItemKind.Snippet)),
        'Every Cangjie completion request must return snippets');
    });
  }).timeout(30000);
});
