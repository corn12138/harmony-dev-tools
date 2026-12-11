import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { checkApiCompatibility } from '../src/tools/apiCompatChecker';
import { INDEX_EXCLUDE_GLOB } from '../src/utils/indexing';

const root = vscode.Uri.file('/workspace/demo');
const page = vscode.Uri.joinPath(root, 'entry/src/main/ets/pages/Index.ets');
const profile = vscode.Uri.joinPath(root, 'build-profile.json5');
let files: Map<string, string>;
let lines: string[];

function configure(product: Record<string, unknown>): void {
  files.set(profile.toString(), JSON.stringify({ app: { products: [{ name: 'default', ...product }] } }));
}

describe('manual API compatibility command', () => {
  beforeEach(() => {
    (vscode as any).__reset();
    vscode.workspace.workspaceFolders = [{ name: 'demo', uri: root, index: 0 }];
    lines = [];
    files = new Map([
      [page.toString(), '@ComponentV2\nstruct Example { @Local count: number = 0; build() { Text("ok") } }'],
      [vscode.Uri.joinPath(root, 'hvigor/hvigor-config.json5').toString(), '{ modelVersion: "26.0.0" }'],
    ]);
    vi.spyOn(vscode.workspace.fs, 'readFile').mockImplementation(async uri => {
      const text = files.get(uri.toString());
      if (text === undefined) throw new Error('unreadable');
      return Buffer.from(text);
    });
    vi.spyOn(vscode.workspace, 'findFiles').mockResolvedValue([page]);
    vi.spyOn(vscode.window, 'createOutputChannel').mockReturnValue({
      clear: () => { lines.length = 0; }, appendLine: (text: string) => lines.push(text),
      show: () => {}, dispose: () => {},
    } as unknown as vscode.OutputChannel);
    vi.spyOn(vscode.window, 'showInformationMessage');
    vi.spyOn(vscode.window, 'showWarningMessage');
  });

  afterEach(() => vi.restoreAllMocks());

  it('checks the minimum runtime independently from a modern target and compile SDK', async () => {
    configure({ compatibleSdkVersion: 11, targetSdkVersion: '26.0.0', compileSdkVersion: '26.0.0' });
    await checkApiCompatibility();
    expect(lines.some(line => line.includes('[WARN]') && line.includes('@ComponentV2') && line.includes('compatibleSdkVersion = 11'))).toBe(true);
    expect(lines.some(line => line.includes('[ERROR]'))).toBe(false);
    expect(lines.join('\n')).toContain('静态扫描未验证这些保护');
    expect(lines.join('\n')).not.toContain('混用了');
    expect(vscode.workspace.findFiles).toHaveBeenCalledWith(expect.anything(), INDEX_EXCLUDE_GLOB, 100);
  });

  it('does not treat a high target as evidence that an explicit lower compiler supports the API', async () => {
    configure({ compatibleSdkVersion: 10, targetSdkVersion: '26.0.0', compileSdkVersion: 11 });
    await checkApiCompatibility();
    expect(lines.some(line => line.includes('[ERROR]') && line.includes('@ComponentV2') && line.includes('compileSdkVersion = 11'))).toBe(true);
    expect(lines.join('\n')).toContain('targetSdkVersion (26.0.0) must not exceed compileSdkVersion (11)');
  });

  it('compares full minor and patch versions when validating SDK ordering', async () => {
    configure({ compatibleSdkVersion: '26.0.2', targetSdkVersion: '26.0.1', compileSdkVersion: '26.0.0' });
    await checkApiCompatibility();
    expect(lines.join('\n')).toContain('compatibleSdkVersion (26.0.2) must not exceed targetSdkVersion (26.0.1)');
    expect(lines.join('\n')).toContain('targetSdkVersion (26.0.1) must not exceed compileSdkVersion (26.0.0)');
  });

  it('reports missing SDK dimensions instead of inferring them from the target', async () => {
    configure({ targetSdkVersion: '26.0.0' });
    await checkApiCompatibility();
    expect(lines.join('\n')).toContain('Minimum-runtime API checks were skipped');
    expect(lines.join('\n')).toContain('compile-time API checks were skipped');
    expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
  });

  it('uses the selected product without mixing versions from another product', async () => {
    files.set(profile.toString(), JSON.stringify({ app: { products: [
      { name: 'old', compatibleSdkVersion: 11, targetSdkVersion: 20, compileSdkVersion: 20 },
      { name: 'new', compatibleSdkVersion: '26.0.0', targetSdkVersion: '26.0.0', compileSdkVersion: '26.0.0' },
    ] } }));
    vi.spyOn(vscode.window, 'showQuickPick').mockResolvedValue('new' as never);
    await checkApiCompatibility();
    expect(vscode.window.showQuickPick).toHaveBeenCalledWith(['old', 'new'], expect.anything());
    expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(expect.stringContaining('No known-rule compatibility issues'));
    expect(lines).toEqual([]);
  });

  it('cancels product selection without scanning or publishing a success result', async () => {
    files.set(profile.toString(), '{ app: { products: [{name:"one"}, {name:"two"}] } }');
    vi.spyOn(vscode.window, 'showQuickPick').mockResolvedValue(undefined);
    await checkApiCompatibility();
    expect(vscode.workspace.findFiles).not.toHaveBeenCalled();
    expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
    expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
  });

  it('does not select ambiguously named products', async () => {
    files.set(profile.toString(), '{ app: { products: [{name:"same"}, {name:"same"}] } }');
    const pick = vi.spyOn(vscode.window, 'showQuickPick');
    await checkApiCompatibility();
    expect(pick).not.toHaveBeenCalled();
    expect(lines.join('\n')).toContain('unique, non-empty name');
  });

  it('reports an invalid SDK without running version-dependent checks', async () => {
    configure({ compatibleSdkVersion: 'invalid', targetSdkVersion: 11 });
    await checkApiCompatibility();
    expect(lines.join('\n')).toContain('Unrecognized compatibleSdkVersion');
    expect(lines.some(line => line.includes('@ComponentV2'))).toBe(false);
  });

  it('checks unsaved profile and source contents without saving them', async () => {
    configure({ compatibleSdkVersion: 11, targetSdkVersion: 11, compileSdkVersion: 11 });
    vscode.workspace.textDocuments = [
      { uri: profile, getText: () => '{ compatibleSdkVersion: 20, targetSdkVersion: 20, compileSdkVersion: 20 }' },
      { uri: page, getText: () => '@Component\nstruct Example { build() { Text("ok") } }' },
    ] as vscode.TextDocument[];
    await checkApiCompatibility();
    expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(expect.stringContaining('compatibleSdkVersion = 20'));
    expect(vscode.workspace.fs.readFile).not.toHaveBeenCalledWith(profile);
    expect(vscode.workspace.fs.readFile).not.toHaveBeenCalledWith(page);
  });

  it('reports unreadable source files and continues to check the remaining files', async () => {
    configure({ compatibleSdkVersion: 11, targetSdkVersion: 20, compileSdkVersion: 20 });
    const unreadable = vscode.Uri.joinPath(root, 'entry/src/main/ets/Missing.ets');
    vi.mocked(vscode.workspace.findFiles).mockResolvedValue([unreadable, page]);
    await checkApiCompatibility();
    expect(lines.join('\n')).toContain('Unable to read this file');
    expect(lines.some(line => line.includes('@ComponentV2') && line.includes('compatibleSdkVersion = 11'))).toBe(true);
    expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
  });
});
