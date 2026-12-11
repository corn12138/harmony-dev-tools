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

export interface HmosPackage {
  /** Human-readable platform, e.g. "macOS（Apple 芯片）". */
  platformLabel: string;
  /** Release asset the installer will fetch; undefined when no prebuilt package exists. */
  asset?: string;
  /** Where the installer puts hm-mcp, as shown to the user. */
  installDir: string;
  /** Shell command for the integrated terminal: the release installer, or a source build. */
  installCommand: string;
  /** Which HarmonyOS development tools package carries hdc on this platform. */
  hdcPackage: string;
}

const SOURCE_INSTALL = `cargo install --locked --git https://github.com/corn12138/HarmonyOS-use --tag ${HMOS_RELEASE_TAG} hm-cli hm-mcp`;

/**
 * Mirrors the platform switch in HarmonyOS-use's install.sh / install.ps1, so the prompt names the
 * exact package that will be downloaded. Binaries only: AI-client registration stays opt-in via `hmos setup`.
 */
export function hmosPackageFor(platform: NodeJS.Platform, arch: string): HmosPackage {
  if (platform === 'darwin') {
    const apple = arch === 'arm64';
    return {
      platformLabel: apple ? 'macOS（Apple 芯片）' : 'macOS（Intel）',
      asset: `harmonyos-use-darwin-${apple ? 'arm64' : 'x86_64'}.tar.gz`,
      installDir: '~/.local/bin',
      installCommand: `curl -fsSL ${HMOS_RAW}/install.sh | sh`,
      hdcPackage: `DevEco Studio 或 Command Line Tools 的 macOS ${apple ? 'ARM（Apple 芯片）' : 'x86（Intel）'}版`,
    };
  }
  if (platform === 'win32') {
    const x64 = arch === 'x64';
    return {
      platformLabel: x64 ? 'Windows（x64）' : `Windows（${arch}）`,
      asset: x64 ? 'harmonyos-use-windows-x86_64.zip' : undefined,
      installDir: '%LOCALAPPDATA%\\HarmonyOS-use\\current',
      installCommand: x64 ? `& ([scriptblock]::Create((Invoke-RestMethod '${HMOS_RAW}/install.ps1')))` : SOURCE_INSTALL,
      hdcPackage: 'DevEco Studio 或 Command Line Tools 的 Windows（64 位）版',
    };
  }
  const x64 = platform === 'linux' && arch === 'x64';
  return {
    platformLabel: platform === 'linux' ? `Linux（${x64 ? 'x64' : arch}）` : `${platform}（${arch}）`,
    asset: x64 ? 'harmonyos-use-linux-x86_64.tar.gz' : undefined,
    installDir: x64 ? '~/.local/bin' : '~/.cargo/bin',
    installCommand: x64 ? `curl -fsSL ${HMOS_RAW}/install.sh | sh` : SOURCE_INSTALL,
    hdcPackage: 'Command Line Tools 的 Linux 版',
  };
}

export interface SetupSummary {
  message: string;
  detail: string;
}

/** Everything the user needs for real-device debugging, in one message instead of a dialog per step. */
export function buildSetupSummary(readiness: Readiness, pkg: HmosPackage): SetupSummary {
  const done = readiness.steps.filter((s) => s.ok);
  const lines: string[] = [`当前电脑：${pkg.platformLabel}`, ''];
  if (done.length) {
    lines.push('已就绪：');
    for (const step of done) lines.push(`  ✓ ${step.title}：${step.detail}`);
    lines.push('');
  }
  if (readiness.missing.length) {
    lines.push('还需要：');
    readiness.missing.forEach((step, i) => {
      const n = `  ${i + 1}. `;
      if (step.id === 'hdc') {
        lines.push(`${n}HarmonyOS 开发工具：从华为下载中心下载「${pkg.hdcPackage}」，hdc 随附其中。`);
      } else if (step.id === 'hmos') {
        lines.push(pkg.asset
          ? `${n}HarmonyOS-use：将下载 ${pkg.platformLabel}版（${pkg.asset}，${HMOS_RELEASE_TAG}），校验 SHA-256 后安装到 ${pkg.installDir}，不修改任何 AI 客户端配置。`
          : `${n}HarmonyOS-use：${pkg.platformLabel} 暂无预编译包，将用 Rust（1.89+）从源码编译安装到 ${pkg.installDir}。`);
      } else {
        lines.push(`${n}手机：设置 → 关于手机，连续点「软件版本」开启开发者模式；在开发者选项中打开「USB 调试」；用数据线连接后在手机弹窗点「允许」。`);
      }
    });
    lines.push('');
  }
  const toolsReady = !readiness.missing.some((s) => s.id !== 'device');
  lines.push(toolsReady
    ? '插上手机后，插件会提示「部署到这台手机」：构建、安装、启动并把报错和崩溃栈标到源码。'
    : '准备完成后插上手机，即可直接部署并在源码中看到报错和崩溃位置。');
  const message = readiness.ready
    ? '真机调试已就绪'
    : toolsReady ? '真机调试只差连接手机' : `真机调试还需准备 ${readiness.missing.length} 项`;
  return { message, detail: lines.join('\n') };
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
