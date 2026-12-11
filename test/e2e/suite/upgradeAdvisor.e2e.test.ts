import * as assert from 'assert';
import * as vscode from 'vscode';
import * as path from 'path';

suite('E2E: Manual Upgrade Advisor', () => {
  test('opens beside the source without editing or stealing focus, and closes when disabled', async () => {
    await vscode.extensions.getExtension('corn12138.harmony-dev-tools')!.activate();
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(path.resolve(__dirname,
      '../../../../test/fixtures/demo-project/entry/src/main/ets/pages/Index.ets')));
    const editor = await vscode.window.showTextDocument(doc);
    const before = { text: doc.getText(), version: doc.version, dirty: doc.isDirty, selection: editor.selection };
    const config = vscode.workspace.getConfiguration('harmony');
    const previous = config.inspect('upgradeAdvisor.mode')?.globalValue;
    try {
      await config.update('upgradeAdvisor.mode', 'manual', vscode.ConfigurationTarget.Global);
      await vscode.commands.executeCommand('harmony.openUpgradeAdvisor');
      await new Promise(resolve => setTimeout(resolve, 300));
      const tabs = vscode.window.tabGroups.all.flatMap(group => group.tabs);
      assert.ok(tabs.some(tab => tab.label === 'API 升级建议'), 'Advisor tab should be available');
      assert.strictEqual(vscode.window.activeTextEditor?.document.uri.toString(), doc.uri.toString());
      assert.strictEqual(doc.getText(), before.text);
      assert.strictEqual(doc.version, before.version);
      assert.strictEqual(doc.isDirty, before.dirty);
      assert.ok(editor.selection.isEqual(before.selection));
      await config.update('upgradeAdvisor.mode', 'off', vscode.ConfigurationTarget.Global);
      await new Promise(resolve => setTimeout(resolve, 300));
      assert.ok(!vscode.window.tabGroups.all.flatMap(group => group.tabs).some(tab => tab.label === 'API 升级建议'));
    } finally {
      await config.update('upgradeAdvisor.mode', 'off', vscode.ConfigurationTarget.Global);
      await config.update('upgradeAdvisor.mode', previous, vscode.ConfigurationTarget.Global);
    }
  });
});
