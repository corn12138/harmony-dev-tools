// Pure readiness logic for the "plug in a phone and debug" path; no vscode imports so it is unit-testable.

export const HMOS_RELEASE_TAG = 'v0.2.0-preview.1';
const HMOS_RAW = `https://raw.githubusercontent.com/corn12138/HarmonyOS-use/${HMOS_RELEASE_TAG}`;
export const HUAWEI_DOWNLOAD_URL = 'https://developer.huawei.com/consumer/cn/download/';

export type ReadinessStepId = 'hdc' | 'hmos' | 'device';

export interface ReadinessProbe {
  /** undefined when hdc could not be found or `hdc list targets` failed. */
  hdcPath?: string;
  hmMcpPath?: string;
  targets: readonly string[];
}

export interface ReadinessStep {
  id: ReadinessStepId;
  ok: boolean;
  title: string;
  detail: string;
}

export interface Readiness {
  steps: ReadinessStep[];
  ready: boolean;
  missing: ReadinessStep[];
}

export function assessReadiness(probe: ReadinessProbe): Readiness {
  const steps: ReadinessStep[] = [
    {
      id: 'hdc',
      ok: Boolean(probe.hdcPath),
      title: 'HarmonyOS 开发工具（hdc）',
      detail: probe.hdcPath ?? '未找到 hdc：安装 DevEco Studio 或 Command Line Tools',
    },
    {
      id: 'hmos',
      ok: Boolean(probe.hmMcpPath),
      title: 'HarmonyOS-use 真机内核（hm-mcp）',
      detail: probe.hmMcpPath ?? '未安装：一键安装后即可读屏、部署、看崩溃栈',
    },
    {
      id: 'device',
      ok: probe.targets.length > 0,
      title: '真机连接',
      detail: probe.targets.length > 0
        ? probe.targets.join(', ')
        : '用数据线连接手机，开启开发者模式与 USB 调试，并在手机上允许调试',
    },
  ];
  const missing = steps.filter((step) => !step.ok);
  return { steps, ready: missing.length === 0, missing };
}

export function newlyConnected(previous: readonly string[], current: readonly string[]): string[] {
  const seen = new Set(previous);
  return current.filter((id) => !seen.has(id));
}

/** Binaries only: no AI-client registration, which users opt into with `hmos setup` themselves. */
export function hmosInstallCommand(platform: NodeJS.Platform): string {
  return platform === 'win32'
    ? `& ([scriptblock]::Create((Invoke-RestMethod '${HMOS_RAW}/install.ps1')))`
    : `curl -fsSL ${HMOS_RAW}/install.sh | sh`;
}

export type ConnectAction = 'prompt' | 'ignore';

export interface ConnectContext {
  newTargets: readonly string[];
  readiness: Readiness;
  isHarmonyProject: boolean;
  /** Device ids the user already answered a connect prompt for in this window. */
  answered: ReadonlySet<string>;
}

/** Decides whether plugging in a device should offer "deploy to this phone". */
export function decideOnConnect(ctx: ConnectContext): ConnectAction {
  if (!ctx.isHarmonyProject) return 'ignore';
  // Wi-Fi targets appear only after the user ran Connect Wi-Fi Device, which already has its own follow-up.
  const fresh = ctx.newTargets.filter((id) => !isNetworkTarget(id) && !ctx.answered.has(id));
  return fresh.length > 0 ? 'prompt' : 'ignore';
}

/** hdc names network devices `ip:port` or `[ipv6]:port`; USB serials never contain a colon. */
export function isNetworkTarget(id: string): boolean {
  return id.includes(':');
}
