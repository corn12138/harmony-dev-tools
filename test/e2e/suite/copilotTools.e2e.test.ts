import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

const EXTENSION_ID = 'corn12138.harmony-dev-tools';

// Echoes each call back, so the test sees exactly what reached hm-mcp without needing a phone.
const FAKE_HM_MCP = `#!/usr/bin/env node
require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const content = [{ type: 'text', text: JSON.stringify(params) }];
  if (params && params.name === 'hm_screenshot') content.push({ type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' });
  const result = method === 'initialize' ? { protocolVersion: '2025-06-18' } : { content, isError: false };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
});
`;

suite('Copilot device tools E2E', () => {
  const config = () => vscode.workspace.getConfiguration('harmony');
  let dir: string;
  let declared: string[];

  suiteSetup(async function () {
    // The fake server relies on a shebang.
    if (process.platform === 'win32') this.skip();
    const extension = vscode.extensions.getExtension(EXTENSION_ID)!;
    await extension.activate();
    declared = extension.packageJSON.contributes.languageModelTools.map((t: { name: string }) => t.name);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-hm-mcp-'));
    const fake = path.join(dir, 'hm-mcp');
    fs.writeFileSync(fake, FAKE_HM_MCP, { mode: 0o755 });
    await config().update('hmosMcpPath', fake, vscode.ConfigurationTarget.Global);
  });

  suiteTeardown(async () => {
    if (!dir) return;
    await config().update('hmosMcpPath', undefined, vscode.ConfigurationTarget.Global);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const invoke = (name: string, input: object) =>
    vscode.lm.invokeTool(name, { input, toolInvocationToken: undefined }, new vscode.CancellationTokenSource().token);

  test('VS Code accepts every declared tool', () => {
    const visible = new Set(vscode.lm.tools.map((t) => t.name));
    assert.deepStrictEqual(declared.filter((name) => !visible.has(name)), []);
    assert.ok(declared.length > 0);
  });

  test('a read reaches hm-mcp with its arguments', async () => {
    const result = await invoke('harmony_hm_elements', { brief: true });
    const text = (result.content[0] as vscode.LanguageModelTextPart).value;
    assert.deepStrictEqual(JSON.parse(text), { name: 'hm_elements', arguments: { brief: true } });
  });

  test('a screenshot comes back as an image part and is not saved to disk', async () => {
    const result = await invoke('harmony_hm_screenshot', {});
    const text = (result.content[0] as vscode.LanguageModelTextPart).value;
    assert.deepStrictEqual(JSON.parse(text).arguments, { save: false });
    assert.strictEqual((result.content[1] as vscode.LanguageModelDataPart).mimeType, 'image/png');
  });
});
