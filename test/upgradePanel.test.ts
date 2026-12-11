import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
const fake = vi.hoisted(() => ({
  receive: undefined as undefined | ((message: any) => Promise<void>),
  disposeCallback: undefined as undefined | (() => void),
  post: vi.fn(), analyze: vi.fn(async () => [{ line: 1, offset: 0 }]), terminate: vi.fn(),
  create: vi.fn(), construct: vi.fn(),
  nativeConstruct: vi.fn(), nativeAnalyze: vi.fn(async () => [{ line: 1, offset: 0 }]), nativeDispose: vi.fn(),
}));
vi.mock('../src/upgrade/analysisSession', () => ({ AnalysisSession: class {
  cancelled = false;
  constructor() { fake.construct(); }
  analyze = fake.analyze;
  dispose = fake.terminate;
} }));
vi.mock('../src/upgrade/nativeAnalysisSession', () => ({ NativeUpgradeAnalysisSession: class {
  cancelled = false;
  constructor(workerPath: string, options: any) { fake.nativeConstruct(workerPath, options); }
  analyze = fake.nativeAnalyze;
  dispose = fake.nativeDispose;
} }));
vi.mock('vscode', async () => {
  const actual: any = await vi.importActual('vscode');
  return { ...actual, ViewColumn: { Beside: -2 }, window: { ...actual.window,
    createWebviewPanel: fake.create,
  } };
});
import * as vscode from 'vscode';
import { openUpgradeAdvisor } from '../src/upgrade/panel';

let panel: any;
let context: any;
let document: any;
beforeEach(() => {
  (vscode as any).__reset();
  vi.clearAllMocks();
  panel = { reveal: vi.fn(), dispose: vi.fn(() => fake.disposeCallback?.()),
    onDidDispose: (cb: any) => { fake.disposeCallback = cb; },
    webview: { html: '', postMessage: fake.post, onDidReceiveMessage: (cb: any) => {
      fake.receive = cb; return { dispose() {} };
    } },
  };
  fake.create.mockReturnValue(panel);
  context = { extensionPath: '/extension', subscriptions: [], workspaceState: { get: () => [], update: vi.fn() } };
  const uri = vscode.Uri.file('/workspace/page.ets');
  document = { uri, fileName: uri.fsPath, getText: () => "import router from '@ohos.router';", save: vi.fn() };
  vscode.workspace.workspaceFolders = [{ name: 'app', uri: vscode.Uri.file('/workspace'), index: 0 }];
  vscode.workspace.textDocuments = [document, { uri: vscode.Uri.file('/workspace/build-profile.json5'), getText: () => '{targetSdkVersion:"26.0.0"}' } as any];
  vscode.window.activeTextEditor = { document } as any;
});
afterEach(() => { panel.dispose(); vi.restoreAllMocks(); });
const flush = async () => { await new Promise(resolve => setTimeout(resolve, 15)); };

describe('manual-only panel contract', () => {
  it('does no analysis on open, edits or saves, and preserves editor focus', async () => {
    openUpgradeAdvisor(context);
    (vscode as any).__fireDidChangeTextDocument(document);
    (vscode as any).__fireDidSaveTextDocument(document);
    await flush();
    expect(fake.construct).not.toHaveBeenCalled();
    expect(fake.analyze).not.toHaveBeenCalled();
    expect(document.save).not.toHaveBeenCalled();
    expect(fake.create.mock.calls[0][2]).toMatchObject({ preserveFocus: true });
  });
  it('analyzes the unsaved buffer only after explicit action and invalidates results without rescanning', async () => {
    const disk = vi.spyOn(vscode.workspace.fs, 'readFile');
    openUpgradeAdvisor(context);
    await fake.receive!({ action: 'scan', scope: 'file' });
    await flush();
    expect(fake.analyze).toHaveBeenCalledWith(document.getText());
    expect(disk).not.toHaveBeenCalled();
    expect(fake.post.mock.calls.at(-1)?.[0].html).toContain('可选现代化');
    (vscode as any).__fireDidChangeTextDocument(document);
    expect(fake.post.mock.calls.at(-1)?.[0].status).toContain('失效');
    expect(fake.analyze).toHaveBeenCalledTimes(1);
    expect(document.save).not.toHaveBeenCalled();
  });
  it('does not open when disabled and closes when disabled during use', async () => {
    (vscode as any).__setConfigurationValue('harmony.upgradeAdvisor.mode', 'off');
    openUpgradeAdvisor(context);
    expect(fake.create).not.toHaveBeenCalled();
    (vscode as any).__setConfigurationValue('harmony.upgradeAdvisor.mode', 'manual');
    openUpgradeAdvisor(context);
    await vscode.workspace.getConfiguration('harmony').update('upgradeAdvisor.mode', 'off');
    expect(panel.dispose).toHaveBeenCalled();
  });
  it('drops late results after cancel', async () => {
    let finish!: (value: any) => void;
    fake.analyze.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    openUpgradeAdvisor(context);
    await fake.receive!({ action: 'scan', scope: 'file' });
    await flush();
    await fake.receive!({ action: 'cancel' });
    finish([{ line: 1, offset: 0 }]);
    await flush();
    expect(fake.post.mock.calls.at(-1)?.[0].status).toContain('已取消');
    expect(fake.terminate).toHaveBeenCalled();
  });
  it('terminates pending analysis on close and ignores its late result', async () => {
    let finish!: (value: any) => void;
    fake.analyze.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    openUpgradeAdvisor(context);
    await fake.receive!({ action: 'scan', scope: 'file' });
    await flush();
    panel.dispose();
    const count = fake.post.mock.calls.length;
    finish([{ line: 1, offset: 0 }]);
    await flush();
    expect(fake.post).toHaveBeenCalledTimes(count);
    expect(fake.terminate).toHaveBeenCalled();
  });
  it('refuses ambiguous products before constructing an analysis worker', async () => {
    (vscode.workspace.textDocuments[1] as any).getText = () => '{ app: { products: [{name:"phone",targetSdkVersion:20},{name:"tablet",targetSdkVersion:22}] } }';
    openUpgradeAdvisor(context);
    await fake.receive!({ action: 'scan', scope: 'workspace' });
    await flush();
    expect(fake.construct).not.toHaveBeenCalled();
    expect(fake.post.mock.calls.at(-1)?.[0].status).toContain('phone, tablet');
  });
  it('ignores unknown messages without dispatching commands or saving', async () => {
    const commands = vi.spyOn(vscode.commands, 'executeCommand');
    openUpgradeAdvisor(context);
    await fake.receive!({ action: 'applyEdit', command: 'harmony.buildHap' });
    expect(commands).not.toHaveBeenCalled();
    expect(document.save).not.toHaveBeenCalled();
    expect(fake.analyze).not.toHaveBeenCalled();
  });

  it('restores the latest result after the webview reconnects', async () => {
    openUpgradeAdvisor(context);
    await fake.receive!({ action: 'scan', scope: 'file' });
    await flush();
    const last = fake.post.mock.calls.at(-1)?.[0];
    await fake.receive!({ action: 'ready' });
    expect(fake.post.mock.calls.at(-1)?.[0]).toEqual(last);
    expect(fake.analyze).toHaveBeenCalledTimes(1);
  });
  it('does not let a delayed ignore write clear a newer scan', async () => {
    let finish!: () => void;
    context.workspaceState.update = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    openUpgradeAdvisor(context);
    const saving = fake.receive!({ action: 'ignore' });
    await flush();
    await fake.receive!({ action: 'scan', scope: 'file' });
    await flush();
    const result = fake.post.mock.calls.at(-1)?.[0];
    finish();
    await saving;
    expect(fake.post.mock.calls.at(-1)?.[0]).toEqual(result);
  });
  it('rejects malformed scan messages without starting any work', async () => {
    openUpgradeAdvisor(context);
    await fake.receive!({ action: 'scan', scope: 'other' });
    await fake.receive!({ action: 'scan', scope: 'workspace', product: {} });
    expect(fake.construct).not.toHaveBeenCalled();
  });

});

describe('analysis engine selection for manual scans', () => {
  it('keeps the original TypeScript worker by default and never constructs native work', async () => {
    openUpgradeAdvisor(context);
    await fake.receive!({ action: 'scan', scope: 'file' });
    await flush();
    expect(fake.construct).toHaveBeenCalledOnce();
    expect(fake.nativeConstruct).not.toHaveBeenCalled();
    expect(fake.post.mock.calls.at(-1)?.[0].status).toContain('完成');
  });
  it('keeps TypeScript in an untrusted workspace even when auto is selected', async () => {
    (vscode as any).__setConfigurationValue('harmony.analysisEngine', 'auto');
    (vscode as any).__setWorkspaceTrusted(false);
    openUpgradeAdvisor(context);
    await fake.receive!({ action: 'scan', scope: 'file' });
    await flush();
    expect(fake.construct).toHaveBeenCalledOnce();
    expect(fake.nativeConstruct).not.toHaveBeenCalled();
  });
  it('uses the native session in a trusted auto workspace only after an explicit scan', async () => {
    (vscode as any).__setConfigurationValue('harmony.analysisEngine', 'auto');
    openUpgradeAdvisor(context);
    (vscode as any).__fireDidChangeTextDocument(document);
    await flush();
    expect(fake.nativeConstruct).not.toHaveBeenCalled();
    await fake.receive!({ action: 'scan', scope: 'file' });
    await flush();
    expect(fake.construct).not.toHaveBeenCalled();
    expect(fake.nativeConstruct).toHaveBeenCalledOnce();
    expect(fake.nativeAnalyze).toHaveBeenCalledWith(document.getText());
    expect(fake.post.mock.calls.at(-1)?.[0].html).toContain('可选现代化');
    expect(fake.nativeDispose).toHaveBeenCalledOnce();
    expect(document.save).not.toHaveBeenCalled();
  });
  it('re-evaluates the opt-in for each document so a configuration change disables native use', async () => {
    (vscode as any).__setConfigurationValue('harmony.analysisEngine', 'auto');
    openUpgradeAdvisor(context);
    await fake.receive!({ action: 'scan', scope: 'file' });
    await flush();
    const options = fake.nativeConstruct.mock.calls[0][1];
    expect(options.canUseNative()).toBe(true);
    (vscode as any).__setConfigurationValue('harmony.analysisEngine', 'typescript');
    expect(options.canUseNative()).toBe(false);
  });
  it('disposes a pending native scan on cancel and drops its late result', async () => {
    (vscode as any).__setConfigurationValue('harmony.analysisEngine', 'auto');
    let finish!: (value: any) => void;
    fake.nativeAnalyze.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    openUpgradeAdvisor(context);
    await fake.receive!({ action: 'scan', scope: 'file' });
    await flush();
    await fake.receive!({ action: 'cancel' });
    expect(fake.nativeDispose).toHaveBeenCalledOnce();
    finish([{ line: 1, offset: 0 }]);
    await flush();
    expect(fake.post.mock.calls.at(-1)?.[0].status).toContain('已取消');
  });
  it('invalidates a native result on edit without rescanning', async () => {
    (vscode as any).__setConfigurationValue('harmony.analysisEngine', 'auto');
    openUpgradeAdvisor(context);
    await fake.receive!({ action: 'scan', scope: 'file' });
    await flush();
    (vscode as any).__fireDidChangeTextDocument(document);
    expect(fake.post.mock.calls.at(-1)?.[0].status).toContain('失效');
    expect(fake.nativeAnalyze).toHaveBeenCalledTimes(1);
  });
});
