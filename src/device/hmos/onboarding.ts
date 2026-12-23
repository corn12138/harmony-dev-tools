import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { resolveHdcPath } from '../../utils/config';
import { listHdcTargets } from '../../utils/hdc';
import { readBundleName } from '../../utils/projectMetadata';
import { getPreferredWorkspaceFolder } from '../../utils/workspace';
import { CONFIG_FILES } from '../../utils/constants';
import { HmMcpClient, resolveHmMcpPath, type HmToolResult } from './mcpClient';
import { prepareAgentArgs } from './agentTools';
import {
  HUAWEI_DOWNLOAD_URL, assessReadiness, buildSetupSummary, decideOnConnect, hmosPackageFor, isNetworkTarget, newlyConnected,
  type HmosPackage, type Readiness, type ReadinessStep,
} from './readiness';
import { collectDeployProblems, type DeployReportShape, type SourceProblem } from './deployDiagnostics';

const INTRO_SHOWN_KEY = 'harmony.realDevice.introShown';
const PREPARE_ALL = '一键准备';
const RECHECK = '已连接，重新检测';
const DEPLOY = '部署到真机';
const OPEN_CHECKLIST = '逐项查看';
const INSTALL_TERMINAL = 'HarmonyOS-use 安装';
const SHOW_LOG_COMMAND = 'harmony.showRealDeviceLog';

/**
 * Owns the path from "nothing installed" to "app running on the phone that was just plugged in":
 * checks tools, offers installs, watches hdc for new USB targets, and deploys through hm-mcp.
 */
export class RealDeviceOnboarding implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private readonly output = vscode.window.createOutputChannel('HarmonyOS 真机');
  private client?: HmMcpClient;
  private clientPath?: string;
  private clientTarget?: string;
  private deploying = false;
  private readonly problems = vscode.languages.createDiagnosticCollection('harmony-device');
  private knownTargets: string[] = [];
  private readonly answered = new Set<string>();
  private watcher?: ReturnType<typeof setInterval>;
  private polling = false;
  private agentCalls = 0;
  private agentStatus?: vscode.StatusBarItem;

  constructor(private readonly context: vscode.ExtensionContext) {
    this.disposables.push(
      this.output,
      this.problems,
      // Internal only (not in package.json): the status bar item needs a command id to open this channel.
      vscode.commands.registerCommand(SHOW_LOG_COMMAND, () => this.output.show()),
      vscode.window.onDidCloseTerminal((terminal) => {
        if (terminal.name === INSTALL_TERMINAL) void this.afterInstall(terminal.exitStatus?.code);
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('harmony.hmosMcpPath') || event.affectsConfiguration('harmony.hdcPath')) {
          this.resetClient();
        }
      }),
    );
  }

  /** Called once after activation: shows the full setup summary once per machine, then watches USB. */
  async start(): Promise<void> {
    const readiness = await this.probe();
    this.knownTargets = readiness.steps.find((s) => s.id === 'device')!.ok ? await this.targets() : [];
    this.startWatcher();
    const toolsMissing = readiness.missing.some((s) => s.id !== 'device');
    if (!toolsMissing || this.context.globalState.get(INTRO_SHOWN_KEY)) return;
    await this.context.globalState.update(INTRO_SHOWN_KEY, true);
    await this.showSummary(readiness);
  }

  /**
   * One message with everything still needed, including which platform package gets downloaded,
   * so the user can approve the whole setup at once instead of answering a dialog per step.
   */
  async showSummary(known?: Readiness): Promise<void> {
    const readiness = known ?? await this.probe();
    const pkg = hmosPackageFor(process.platform, process.arch);
    const { message, detail } = buildSetupSummary(readiness, pkg);
    const missing = new Set(readiness.missing.map((s) => s.id));
    const buttons: string[] = [];
    if (missing.has('hdc') || missing.has('hmos')) buttons.push(PREPARE_ALL);
    else if (missing.has('device')) buttons.push(RECHECK);
    else buttons.push(DEPLOY);
    buttons.push(OPEN_CHECKLIST);
    const choice = await vscode.window.showInformationMessage(message, { modal: true, detail }, ...buttons);
    if (choice === PREPARE_ALL) {
      if (missing.has('hmos')) this.runInstaller(pkg);
      if (missing.has('hdc')) await vscode.env.openExternal(vscode.Uri.parse(HUAWEI_DOWNLOAD_URL));
    } else if (choice === RECHECK) {
      await this.showSummary();
    } else if (choice === DEPLOY) {
      await this.deploy();
    } else if (choice === OPEN_CHECKLIST) {
      await this.showChecklist();
    }
  }

  private runInstaller(pkg: HmosPackage): void {
    const terminal = vscode.window.createTerminal({
      name: INSTALL_TERMINAL,
      ...(process.platform === 'win32' ? { shellPath: 'powershell.exe' } : {}),
    });
    terminal.show();
    // Exit afterwards so onDidCloseTerminal tells us the install finished.
    terminal.sendText(`${pkg.installCommand}; exit`);
  }

  async probe(): Promise<Readiness> {
    let hdcPath: string | undefined;
    let targets: string[] = [];
    try {
      targets = await listHdcTargets(4000);
      hdcPath = await resolveHdcPath();
    } catch {
      hdcPath = undefined;
    }
    const hmMcpPath = resolveHmMcpPath(vscode.workspace.getConfiguration('harmony').get<string>('hmosMcpPath'));
    return assessReadiness({ hdcPath, hmMcpPath, targets });
  }

  async showChecklist(): Promise<void> {
    const readiness = await this.probe();
    type Item = vscode.QuickPickItem & { step?: ReadinessStep; deploy?: boolean };
    const items: Item[] = readiness.steps.map((step) => ({
      label: `${step.ok ? '$(pass-filled)' : '$(circle-large-outline)'} ${step.title}`,
      detail: step.detail,
      step,
    }));
    if (readiness.ready) items.push({ label: '$(rocket) 部署到真机', detail: '构建 → 安装 → 启动 → 汇总报错', deploy: true });
    const picked = await vscode.window.showQuickPick(items, {
      title: readiness.ready ? '真机调试已就绪' : `真机调试准备（还差 ${readiness.missing.length} 步）`,
      placeHolder: '选择未完成的一项开始处理',
    });
    if (!picked) return;
    if (picked.deploy) return void (await this.deploy());
    if (picked.step && !picked.step.ok) await this.fix(picked.step);
    else if (picked.step) await this.showChecklist();
  }

  private async fix(step: ReadinessStep): Promise<void> {
    if (step.id === 'hdc') {
      const choice = await vscode.window.showInformationMessage(
        `请下载「${hmosPackageFor(process.platform, process.arch).hdcPackage}」，hdc 随附其中。装好后回来重新检测。`,
        '打开华为下载中心', '手动指定 hdc 路径', '重新检测',
      );
      if (choice === '打开华为下载中心') await vscode.env.openExternal(vscode.Uri.parse(HUAWEI_DOWNLOAD_URL));
      else if (choice === '手动指定 hdc 路径') await vscode.commands.executeCommand('workbench.action.openSettings', 'harmony.hdcPath');
      else if (choice === '重新检测') await this.showChecklist();
      return;
    }
    if (step.id === 'hmos') {
      const pkg = hmosPackageFor(process.platform, process.arch);
      const what = pkg.asset ? `${pkg.platformLabel}版（${pkg.asset}）` : `${pkg.platformLabel}源码编译版`;
      const choice = await vscode.window.showInformationMessage(
        `将在终端安装 HarmonyOS-use ${what} 到 ${pkg.installDir}，不修改 AI 客户端配置。`,
        { modal: true }, '在终端安装', '手动指定 hm-mcp 路径',
      );
      if (choice === '在终端安装') {
        this.runInstaller(pkg);
      } else if (choice === '手动指定 hm-mcp 路径') {
        await vscode.commands.executeCommand('workbench.action.openSettings', 'harmony.hmosMcpPath');
      }
      return;
    }
    const choice = await vscode.window.showInformationMessage(
      '手机上：设置 → 关于手机 → 连续点「软件版本」开启开发者模式；再在 开发者选项 打开「USB 调试」。用数据线连接后，在手机弹窗里点「允许」。',
      '已连接，重新检测',
    );
    if (choice) await this.showChecklist();
  }

  private async afterInstall(code: number | undefined): Promise<void> {
    this.resetClient();
    const readiness = await this.probe();
    if (readiness.steps.find((s) => s.id === 'hmos')!.ok) {
      void vscode.window.showInformationMessage('HarmonyOS-use 已安装。插上手机即可直接部署。');
    } else {
      void vscode.window.showWarningMessage(`HarmonyOS-use 安装未完成（退出码 ${code ?? '未知'}），请查看终端输出。`, '重试')
        .then((c) => c && this.showChecklist());
    }
  }

  private startWatcher(): void {
    const interval = Math.max(2000, vscode.workspace.getConfiguration('harmony').get<number>('devicePollInterval', 5000));
    // A background window cannot show the prompt usefully; catch up as soon as it regains focus.
    this.watcher = setInterval(() => { if (vscode.window.state.focused) void this.poll(); }, interval);
    this.disposables.push(vscode.window.onDidChangeWindowState((state) => { if (state.focused) void this.poll(); }));
  }

  private async poll(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      const current = await this.targets();
      const added = newlyConnected(this.knownTargets, current);
      this.knownTargets = current;
      if (added.length === 0) return;
      const readiness = await this.probe();
      const action = decideOnConnect({
        newTargets: added, readiness, isHarmonyProject: this.projectRoot() !== undefined, answered: this.answered,
      });
      if (action !== 'prompt') return;
      const target = added.find((id) => !isNetworkTarget(id) && !this.answered.has(id))!;
      added.forEach((id) => this.answered.add(id));
      const buttons = readiness.steps.find((s) => s.id === 'hmos')!.ok ? ['部署到这台手机'] : ['安装 HarmonyOS-use'];
      const choice = await vscode.window.showInformationMessage(`检测到真机 ${target}`, ...buttons);
      if (choice === '部署到这台手机') await this.deploy(target);
      else if (choice === '安装 HarmonyOS-use') await this.fix(readiness.steps.find((s) => s.id === 'hmos')!);
    } finally {
      this.polling = false;
    }
  }

  private async targets(): Promise<string[]> {
    try { return await listHdcTargets(4000); } catch { return []; }
  }

  private projectRoot(): vscode.Uri | undefined {
    const folder = getPreferredWorkspaceFolder();
    if (!folder) return undefined;
    return fs.existsSync(path.join(folder.uri.fsPath, CONFIG_FILES.BUILD_PROFILE)) ? folder.uri : undefined;
  }

  private getClient(target?: string): HmMcpClient | undefined {
    const exe = resolveHmMcpPath(vscode.workspace.getConfiguration('harmony').get<string>('hmosMcpPath'));
    if (!exe) return undefined;
    // HMOS_TARGET is fixed per hm-mcp process, so a different phone needs a new one.
    if (!this.client || this.clientPath !== exe || (target && target !== this.clientTarget)) {
      this.resetClient();
      this.client = new HmMcpClient({ executable: exe, target });
      this.clientPath = exe;
      this.clientTarget = target;
    }
    return this.client;
  }

  private resetClient(): void {
    this.client?.dispose();
    this.client = undefined;
    this.clientPath = undefined;
    this.clientTarget = undefined;
  }

  async deploy(target?: string): Promise<void> {
    if (this.deploying) {
      void vscode.window.showInformationMessage('已有一次真机部署在进行中。');
      return;
    }
    const root = this.projectRoot();
    if (!root) {
      void vscode.window.showWarningMessage('当前工作区不是 HarmonyOS 工程（缺少 build-profile.json5）。');
      return;
    }
    const bundle = await readBundleName(root);
    if (!bundle) {
      void vscode.window.showWarningMessage('读不到 AppScope/app.json5 里的 bundleName。');
      return;
    }
    const client = this.getClient(target);
    if (!client) {
      await vscode.commands.executeCommand('harmony.buildAndRun');
      return;
    }
    this.deploying = true;
    this.problems.clear();
    try {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `部署 ${bundle} 到真机`, cancellable: true },
        async (progress, token) => {
          progress.report({ message: '构建 → 安装 → 启动 → 等首屏' });
          const abort = new AbortController();
          const cancel = token.onCancellationRequested(() => abort.abort());
          try {
            const result = await client.callTool('hm_dev_deploy', { project: root.fsPath, bundle }, abort.signal);
            this.report(root.fsPath, bundle, result.text, result.structured, result.isError, true);
          } catch (error) {
            if (token.isCancellationRequested) {
              this.output.appendLine('部署已取消。');
              return;
            }
            this.output.appendLine(String(error));
            this.output.show(true);
            void vscode.window.showErrorMessage(`hm-mcp 不可用：${(error as Error).message}`);
          } finally {
            cancel.dispose();
          }
        },
      );
    } finally {
      this.deploying = false;
    }
  }

  /**
   * Runs a Copilot tool call on the extension's own hm-mcp client, so the agent shares the person's
   * device lease and queue, and an agent deploy still lands its build errors and crash in Problems.
   */
  async callForAgent(tool: string, input: Record<string, unknown>, token: vscode.CancellationToken): Promise<HmToolResult> {
    const root = this.projectRoot();
    const prepared = prepareAgentArgs(tool, input, {
      projectRoot: root?.fsPath,
      bundle: root ? await readBundleName(root) : undefined,
    });
    if (!prepared.ok) throw new Error(prepared.error);
    const client = this.getClient(this.clientTarget);
    if (!client) throw new Error('未找到 hm-mcp。请让用户运行命令「HarmonyOS: 准备真机调试」安装 HarmonyOS-use。');

    this.output.appendLine(`[Copilot] ${tool} ${JSON.stringify(prepared.args)}`);
    this.setAgentBusy(+1);
    const abort = new AbortController();
    if (token.isCancellationRequested) abort.abort();
    const cancel = token.onCancellationRequested(() => abort.abort());
    try {
      const result = await client.callTool(tool, prepared.args, abort.signal);
      if (tool === 'hm_dev_deploy') {
        this.problems.clear();
        // The agent reads the result itself; popups would only interrupt the person watching.
        this.report(String(prepared.args.project), String(prepared.args.bundle), result.text, result.structured, result.isError, false);
      } else if (result.isError) {
        this.output.appendLine(result.text);
      }
      return result;
    } finally {
      cancel.dispose();
      this.setAgentBusy(-1);
    }
  }

  private setAgentBusy(delta: number): void {
    this.agentCalls += delta;
    if (!this.agentStatus) {
      this.agentStatus = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
      this.agentStatus.text = '$(device-mobile) Copilot 正在操作真机';
      this.agentStatus.tooltip = '点击查看 Copilot 对真机的每一步操作';
      this.agentStatus.command = SHOW_LOG_COMMAND;
      this.disposables.push(this.agentStatus);
    }
    if (this.agentCalls > 0) this.agentStatus.show();
    else this.agentStatus.hide();
  }

  private report(root: string, bundle: string, text: string, structured: unknown, isError: boolean, notify: boolean): void {
    this.output.appendLine(`\n=== ${new Date().toLocaleTimeString()} 部署 ${bundle} ===`);
    this.output.appendLine(text);
    const shape = (structured ?? {}) as DeployReportShape;
    // Persisted so reopening the window does not report a crash that was already shown last time.
    const faultKey = `harmony.realDevice.lastFaultFile.${bundle}`;
    const previousFaultFile = this.context.workspaceState.get<string>(faultKey);
    const problems = collectDeployProblems(shape, root, fs.existsSync, { bundle, previousFaultFile });
    const latest = shape.logs?.fault_files?.[0];
    if (latest && latest !== previousFaultFile) void this.context.workspaceState.update(faultKey, latest);
    this.publishProblems(problems);
    if (!notify) return;

    const headline = text.split('\n')[0] || (isError ? '部署失败' : '已在真机上启动');
    const crash = problems.find((p) => p.source === 'crash');
    if (isError || crash) {
      const buttons = problems.length ? ['查看问题', '查看日志'] : ['查看日志'];
      void vscode.window.showErrorMessage(crash ? crash.message : headline, ...buttons).then((choice) => {
        if (choice === '查看问题') void vscode.commands.executeCommand('workbench.actions.view.problems');
        else if (choice === '查看日志') this.output.show();
      });
    } else {
      void vscode.window.showInformationMessage(headline);
    }
  }

  private publishProblems(problems: readonly SourceProblem[]): void {
    const byFile = new Map<string, vscode.Diagnostic[]>();
    for (const problem of problems) {
      const at = new vscode.Position(Math.max(0, problem.line - 1), Math.max(0, problem.column - 1));
      const diagnostic = new vscode.Diagnostic(
        new vscode.Range(at, at.translate(0, 1)),
        problem.message,
        problem.severity === 'error' ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning,
      );
      diagnostic.source = problem.source === 'crash' ? 'HarmonyOS 真机' : 'hvigor';
      diagnostic.relatedInformation = problem.related?.map((frame) => new vscode.DiagnosticRelatedInformation(
        new vscode.Location(vscode.Uri.file(frame.file), new vscode.Position(frame.line - 1, Math.max(0, frame.column - 1))),
        `调用栈：${frame.label}`,
      ));
      const list = byFile.get(problem.file) ?? [];
      list.push(diagnostic);
      byFile.set(problem.file, list);
    }
    for (const [file, diagnostics] of byFile) this.problems.set(vscode.Uri.file(file), diagnostics);
  }

  dispose(): void {
    if (this.watcher) clearInterval(this.watcher);
    this.resetClient();
    this.disposables.forEach((d) => d.dispose());
  }
}
