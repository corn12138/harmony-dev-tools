// Pure rules for proxying Copilot tool calls to hm-mcp; no vscode imports so it is unit-testable.

/** package.json declares each hm-mcp tool as `harmony_<hm tool>` so it cannot collide with other extensions. */
export const COPILOT_TOOL_PREFIX = 'harmony_';

export function hmToolName(copilotName: string): string {
  return copilotName.startsWith(COPILOT_TOOL_PREFIX) ? copilotName.slice(COPILOT_TOOL_PREFIX.length) : copilotName;
}

export interface AgentWorkspace {
  projectRoot?: string;
  bundle?: string;
}

export type PreparedArgs = { ok: true; args: Record<string, unknown> } | { ok: false; error: string };

export function prepareAgentArgs(tool: string, input: Record<string, unknown>, workspace: AgentWorkspace): PreparedArgs {
  const args = { ...input };
  if (tool === 'hm_dev_deploy') {
    args.project ??= workspace.projectRoot;
    args.bundle ??= workspace.bundle;
    if (!args.project) return { ok: false, error: '当前工作区不是 HarmonyOS 工程（缺少 build-profile.json5），请传入 project。' };
    if (!args.bundle) return { ok: false, error: '读不到 AppScope/app.json5 里的 bundleName，请传入 bundle。' };
  }
  // hm-mcp's cwd is the extension host's, so a default save would scatter PNGs outside the project.
  if (tool === 'hm_screenshot' && args.save === undefined && args.dir === undefined) args.save = false;
  return { ok: true, args };
}

export interface ToolConfirmation {
  title: string;
  message: string;
}

/**
 * Which calls Copilot must stop and ask the person about before running. Copilot also offers its own
 * "always allow" per tool, so this only decides the default the person sees the first time.
 */
export function confirmationFor(tool: string, args: Record<string, unknown>): ToolConfirmation | undefined {
  switch (tool) {
    case 'hm_dev_deploy':
      return {
        title: '构建并安装到真机？',
        message: `会重新构建 \`${String(args.bundle ?? '当前工程')}\` 并覆盖安装到手机上，然后启动它。`,
      };
    case 'hm_run_steps': {
      const steps = Array.isArray(args.steps) ? args.steps : [args.steps];
      const kinds = [...new Set(steps.map((s) => String((s as { type?: unknown } | null)?.type ?? '?')))];
      return { title: '在真机上执行操作？', message: `共 ${steps.length} 步：${kinds.map((k) => `\`${k}\``).join('、')}` };
    }
    case 'hm_visual':
      // `{}` only returns a preview frame; taps happen once targets are given.
      return Array.isArray(args.targets) && args.targets.length
        ? { title: '在真机上按位置点击？', message: `按截图位置点击 ${args.targets.length} 处。` }
        : undefined;
    case 'hm_flow_run':
      return args.dry_run === true
        ? undefined
        : { title: '在真机上回放流程？', message: `回放流程 \`${String(args.flow)}\`，会真实点击和输入。` };
    case 'hm_flow_publish':
      return { title: '发布流程到仓库？', message: `把流程发布为 \`${String(args.as)}\`${args.overwrite ? '，并覆盖同名流程' : ''}。` };
    case 'hm_flow_update':
      return { title: '同步流程仓库？', message: '从远端拉取并重新索引已保存的流程。' };
    default:
      // Reads (screen, logs, app info, flow reports) and local-only diagnostics run without asking.
      return undefined;
  }
}
