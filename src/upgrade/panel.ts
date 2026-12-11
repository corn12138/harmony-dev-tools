import * as vscode from 'vscode';
import * as path from 'node:path';
import JSON5 from 'json5';
import { parseProjectSdk } from '../utils/harmonySdk';
import { AnalysisSession } from './analysisSession';
import { NativeUpgradeAnalysisSession, type UpgradeAnalyzer } from './nativeAnalysisSession';
import { scanFiles } from './scanService';
import { ROUTER_RULE } from './rules';
import { affectsScan } from './changeScope';
import { renderAdvisorShell, escapeHtml } from './view';

const RULE = ROUTER_RULE.id;
const DOC = ROUTER_RULE.evidence.url;
const EXCLUDE = '**/{node_modules,oh_modules,build,dist,.git,.hvigor}/**';
const LIMIT = 1024 * 1024;

/** Same opt-in as the shared analysis engine: trusted workspace and explicit auto. */
function nativeAllowed(): boolean {
  return vscode.workspace.isTrusted
    && vscode.workspace.getConfiguration('harmony').get<string>('analysisEngine', 'typescript') === 'auto';
}

let current: vscode.WebviewPanel | undefined;

export function openUpgradeAdvisor(context: vscode.ExtensionContext): void {
  if (vscode.workspace.getConfiguration('harmony').get<string>('upgradeAdvisor.mode', 'manual') === 'off') return;
  if (current) { current.reveal(undefined, true); return; }
  const editor = vscode.window.activeTextEditor;
  const file = editor?.document.uri;
  const folder = file ? vscode.workspace.getWorkspaceFolder(file) : vscode.workspace.workspaceFolders?.[0];
  const panel = vscode.window.createWebviewPanel('harmonyUpgradeAdvisor', 'API 升级建议',
    { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true }, { enableScripts: true, localResourceRoots: [] });
  current = panel;
  let run = 0;
  let activeScope: 'file' | 'workspace' | undefined;
  let session: UpgradeAnalyzer | undefined;
  let closed = false;
  let locations: { uri: vscode.Uri; line: number }[] = [];
  const ignored = new Set(context.workspaceState.get<string[]>('upgradeAdvisor.ignored', []));
  const disposables: vscode.Disposable[] = [];
  let storageWrite = Promise.resolve();
  let latestView = { status: '尚未分析。多个 product 时请输入名称。', html: '' };
  const stop = () => { run++; session?.dispose(); session = undefined; };
  const post = (status: string, html = '') => {
    latestView = { status, html };
    if (!closed) void panel.webview.postMessage(latestView);
  };
  panel.webview.html = renderAdvisorShell(folder?.name, file?.fsPath);

  async function scan(scope: unknown, product: unknown): Promise<void> {
    stop();
    const id = run;
    activeScope = scope === 'workspace' ? 'workspace' : 'file';
    const valid = () => !closed && run === id;
    locations = [];
    if (!folder) { post('请先打开工作区。'); return; }
    post('正在分析，可随时取消。');
    let summary = '';
    let scanned = 0;
    let skipped = 0;
    let matched = 0;
    const results: string[] = [];
    try {
      const profileUri = vscode.Uri.joinPath(folder.uri, 'build-profile.json5');
      const openProfile = vscode.workspace.textDocuments.find(d => d.uri.toString() === profileUri.toString());
      const profile = openProfile?.getText() ?? Buffer.from(await vscode.workspace.fs.readFile(profileUri)).toString('utf8');
      if (!valid()) return;
      const selection = parseProjectSdk(profile, typeof product === 'string' && product.trim() ? product.trim() : undefined);
      const parsed = JSON5.parse(profile);
      const names = Array.isArray(parsed?.app?.products) ? parsed.app.products.map((p: { name?: string }) => p?.name ?? '(未命名)').join(', ') : '';
      if (selection.errors.length) { post(`需要核实：${selection.errors.join(' ')} 可用 product：${names}`); return; }
      summary = `<p>Product：${escapeHtml(selection.productName ?? '根配置')}<br>${['compileSdkVersion', 'targetSdkVersion', 'compatibleSdkVersion'].map(key => `${key}: ${escapeHtml(selection.versions[key as keyof typeof selection.versions]?.rawValue ?? '未配置')}`).join('<br>')}</p>`;
      const uris = scope === 'workspace'
        ? await vscode.workspace.findFiles(new vscode.RelativePattern(folder, '**/*.ets'), EXCLUDE)
        : file?.fsPath.endsWith('.ets') ? [file] : [];
      if (!valid()) return;
      if (!uris.length) { post('当前范围没有可分析的 ArkTS 文件。', summary); return; }
      const workerPath = path.join(context.extensionPath, 'dist', 'upgrade', 'worker.js');
      // Default TypeScript keeps the original worker path; the native session is
      // chosen per explicit scan and re-checks the opt-in before every document.
      const worker: UpgradeAnalyzer = nativeAllowed()
        ? new NativeUpgradeAnalysisSession(workerPath, { extensionPath: context.extensionPath, canUseNative: nativeAllowed })
        : new AnalysisSession(workerPath);
      session = worker;
      const byId = new Map(uris.map(uri => [uri.toString(), uri]));
      const report = await scanFiles(uris.map(uri => ({ id: uri.toString() })), {
        cancelled: () => !valid(),
        analyze: text => worker.analyze(text),
        read: async ({ id: fileId }) => {
          const uri = byId.get(fileId)!;
          const open = vscode.workspace.textDocuments.find(d => d.uri.toString() === fileId);
          if (open) {
            const text = open.getText();
            return Buffer.byteLength(text, 'utf8') > LIMIT ? null : text;
          }
          const stat = await vscode.workspace.fs.stat(uri);
          if (!valid() || stat.size > LIMIT) return null;
          const bytes = await vscode.workspace.fs.readFile(uri);
          return bytes.byteLength > LIMIT ? null : Buffer.from(bytes).toString('utf8');
        },
        progress: (count, total, failures) => {
          if (valid()) post(`已分析 ${count}/${total}，跳过 ${failures}。`);
        },
      });
      scanned = report.scanned;
      skipped = report.issues.length;
      matched = report.matched;
      if (!ignored.has(RULE)) for (const location of report.locations) {
        const uri = byId.get(location.id)!;
        const index = locations.push({ uri, line: location.occurrence.line }) - 1;
        results.push(`<button data-action="source" data-index="${index}">${escapeHtml(vscode.workspace.asRelativePath(uri))}:${location.occurrence.line}</button>`);
      }
      if (report.issues.length) {
        summary += `<details><summary>跳过与读取失败（${report.issues.length}）</summary>${report.issues.slice(0, 200).map(issue => `<p>${escapeHtml(vscode.workspace.asRelativePath(byId.get(issue.id)!))}：${issue.reason === 'too-large' ? '超过 1 MiB' : '读取失败'}</p>`).join('')}<p>最多展示 200 项。</p></details>`;
      }
      if (!valid()) return;
      const card = results.length ? `<section><h3>${escapeHtml(ROUTER_RULE.title)}</h3><p>${escapeHtml(ROUTER_RULE.rationale)}</p><p>${escapeHtml(ROUTER_RULE.migrationNotes)}</p><p>依据核对日期：${escapeHtml(ROUTER_RULE.evidence.checkedAt)}</p><button data-action="docs">查看官方迁移指南</button><button data-action="ignore">忽略此规则</button><p>${results.join('<br>')}</p></section>` : '<p>本次规则与范围内未发现未忽略的建议，不等于全量 API 兼容验证。</p>';
      post(`${skipped ? '部分完成' : '完成'}：已分析 ${scanned}/${uris.length}，跳过或读取失败 ${skipped}。匹配 ${matched} 处，最多展示 200 处。${ignored.has(RULE) ? '路由建议已忽略。' : ''}`, summary + card);
    } catch {
      if (valid()) post('分析失败：请检查工程配置与已安装的插件构建。结果不能用于兼容性结论。');
    } finally {
      if (valid()) { session?.dispose(); session = undefined; }
    }
  }

  disposables.push(panel.webview.onDidReceiveMessage(async message => {
    if (!message || typeof message !== 'object' || closed) return;
    if (message.action === 'ready') { if (!closed) void panel.webview.postMessage(latestView); }
    else if (message.action === 'scan' && (message.scope === 'file' || message.scope === 'workspace') && (message.product === undefined || typeof message.product === 'string')) { void scan(message.scope, message.product); }
    else if (message.action === 'cancel') { activeScope = undefined; stop(); locations = []; post('已取消，结果已清除。'); }
    else if (message.action === 'ignore' || message.action === 'restore') {
      stop(); locations = [];
      if (message.action === 'ignore') ignored.add(RULE); else ignored.clear();
      const revision = run;
      const snapshot = [...ignored];
      // Serialize persistence and fence feedback: an older storage completion must
      // not clear a newer scan's result or overwrite a later ignore preference.
      storageWrite = storageWrite.catch(() => {}).then(() => context.workspaceState.update('upgradeAdvisor.ignored', snapshot));
      try {
        await storageWrite;
        if (!closed && run === revision) post('忽略设置已更新，点击分析刷新结果。');
      } catch {
        if (!closed && run === revision) post('忽略设置仅在本次面板中生效，持久化失败。');
      }
    } else if (message.action === 'docs') { await vscode.env.openExternal(vscode.Uri.parse(DOC)); }
    else if (message.action === 'source' && typeof message.index === 'string' && /^\d+$/.test(message.index)) {
      const loc = locations[Number(message.index)];
      if (loc) await vscode.window.showTextDocument(loc.uri, { selection: new vscode.Range(loc.line - 1, 0, loc.line - 1, 0), preview: true });
    }
  }));
  const invalidate = (uri: vscode.Uri) => {
    if (!activeScope || !folder || !affectsScan(uri.fsPath, folder.uri.fsPath, file?.fsPath, activeScope)) return;
    // Once stale, further keystrokes do not cause repeated webview updates.
    activeScope = undefined;
    stop(); locations = []; post('文件或配置已变化，结果已失效。请手动重新分析。');
  };
  disposables.push(vscode.workspace.onDidChangeTextDocument(event => {
    invalidate(event.document.uri);
  }));
  if (folder) {
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, '**/*.{ets,json5}'));
    disposables.push(watcher, watcher.onDidChange(invalidate), watcher.onDidCreate(invalidate), watcher.onDidDelete(invalidate));
  }
  disposables.push(vscode.workspace.onDidChangeWorkspaceFolders(() => panel.dispose()));
  disposables.push(vscode.workspace.onDidChangeConfiguration(event => {
    if (event.affectsConfiguration('harmony.upgradeAdvisor.mode') && vscode.workspace.getConfiguration('harmony').get('upgradeAdvisor.mode') === 'off') panel.dispose();
  }));
  panel.onDidDispose(() => {
    closed = true; stop(); current = undefined;
    disposables.forEach(item => item.dispose());
  });
  context.subscriptions.push(panel);
}
