import * as vscode from 'vscode';
import type { RealDeviceOnboarding } from './onboarding';
import { confirmationFor, hmToolName } from './agentTools';

interface DeclaredTool {
  name: string;
}

/**
 * Exposes hm-mcp to Copilot through the extension's own client instead of a second hm-mcp process:
 * one process means one device lease, and the person's and the agent's calls share one queue.
 */
export function registerCopilotTools(context: vscode.ExtensionContext, onboarding: () => Promise<RealDeviceOnboarding>): void {
  // lm.registerTool only exists from VS Code 1.95; older hosts also ignore the manifest entries.
  if (typeof vscode.lm?.registerTool !== 'function') return;
  const declared: DeclaredTool[] = context.extension.packageJSON.contributes?.languageModelTools ?? [];
  for (const { name } of declared) {
    const tool = hmToolName(name);
    context.subscriptions.push(vscode.lm.registerTool<Record<string, unknown>>(name, {
      prepareInvocation: (options) => {
        const confirmation = confirmationFor(tool, options.input ?? {});
        return {
          invocationMessage: `HarmonyOS 真机：${tool}`,
          confirmationMessages: confirmation && { title: confirmation.title, message: new vscode.MarkdownString(confirmation.message) },
        };
      },
      invoke: async (options, token) => {
        if (!vscode.workspace.isTrusted) throw new Error('工作区未受信任，HarmonyOS 真机工具不可用。');
        const result = await (await onboarding()).callForAgent(tool, options.input ?? {}, token);
        return new vscode.LanguageModelToolResult([
          new vscode.LanguageModelTextPart(result.text || (result.isError ? '调用失败，hm-mcp 没有返回说明。' : '完成。')),
          ...result.images.map((image) => vscode.LanguageModelDataPart.image(Buffer.from(image.data, 'base64'), image.mimeType)),
        ]);
      },
    }));
  }
}
