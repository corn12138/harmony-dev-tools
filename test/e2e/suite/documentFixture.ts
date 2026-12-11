import * as assert from 'assert';
import { randomUUID } from 'crypto';
import * as path from 'path';
import * as vscode from 'vscode';

const FIXTURE_ROOT = path.resolve(__dirname, '../../../../test/fixtures/demo-project');

export async function showTestDocument(document: vscode.TextDocument): Promise<void> {
  // Command tests open output panels, which can retain text focus even when a
  // document tab is selected in a background extension-test window.
  await vscode.commands.executeCommand('workbench.action.closePanel');
  // Nested fixtures need separate tabs so opening a second clean document
  // cannot replace and close the first preview document.
  await vscode.window.showTextDocument(document, { preview: false, preserveFocus: false });
  await new Promise<void>((resolve, reject) => {
    const inspect = () => {
      if (vscode.window.activeTextEditor?.document.uri.toString() !== document.uri.toString()) return;
      clearTimeout(timer);
      listener.dispose();
      resolve();
    };
    const listener = vscode.window.onDidChangeActiveTextEditor(inspect);
    const timer = setTimeout(() => {
      listener.dispose();
      reject(new Error(`The fixture did not receive editor focus: ${document.uri.fsPath}`));
    }, 3000);
    inspect();
  });
}

export async function withArkTsDocument(text: string, run: (document: vscode.TextDocument) => Promise<void>): Promise<void> {
  const directory = vscode.Uri.file(path.join(FIXTURE_ROOT, 'entry/src/main/ets/pages', `stress-${randomUUID()}`));
  const uri = vscode.Uri.joinPath(directory, 'Fixture.ets');
  let document: vscode.TextDocument | undefined;
  await vscode.workspace.fs.createDirectory(directory);
  try {
    await vscode.workspace.fs.writeFile(uri, Buffer.from(text));
    document = await vscode.workspace.openTextDocument(uri);
    document = await vscode.languages.setTextDocumentLanguage(document, 'arkts');
    await showTestDocument(document);
    await run(document);
  } finally {
    // A timed-out test may finish after another editor becomes active. Never
    // use global undo or close-active-editor commands to clean up its document.
    if (document && !document.isClosed && document.isDirty) {
      assert.ok(await document.save(), 'The temporary ArkTS document must save before cleanup');
    }
    const tabs = vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(tab =>
      tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === uri.toString());
    if (tabs.length) assert.ok(await vscode.window.tabGroups.close(tabs, true), 'Temporary tabs must close');
    await vscode.workspace.fs.delete(directory, { recursive: true });
  }
}

export function waitForDiagnostics(
  uri: vscode.Uri,
  predicate: (diagnostics: readonly vscode.Diagnostic[]) => boolean,
  timeoutMs = 8000,
): Promise<readonly vscode.Diagnostic[]> {
  return new Promise((resolve, reject) => {
    const inspect = () => {
      const diagnostics = vscode.languages.getDiagnostics(uri);
      if (predicate(diagnostics)) {
        clearTimeout(timer);
        listener.dispose();
        resolve(diagnostics);
      }
    };
    const listener = vscode.languages.onDidChangeDiagnostics(event => {
      if (event.uris.some(changed => changed.toString() === uri.toString())) inspect();
    });
    const timer = setTimeout(() => {
      listener.dispose();
      const codes = vscode.languages.getDiagnostics(uri).slice(0, 20).map(diagnostic => diagnostic.code);
      reject(new Error(`Expected diagnostics were not published within ${timeoutMs}ms for ${uri.fsPath}; current codes: ${JSON.stringify(codes)}`));
    }, timeoutMs);
    inspect();
  });
}

export async function replaceDocument(document: vscode.TextDocument, text: string): Promise<void> {
  const edit = new vscode.WorkspaceEdit();
  edit.replace(document.uri, new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length)), text);
  assert.ok(await vscode.workspace.applyEdit(edit), 'Document replacement must be accepted');
  assert.strictEqual(document.getText(), text, 'Replacement must reach the intended document');
}
