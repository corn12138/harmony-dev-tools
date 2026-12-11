import * as vscode from 'vscode';
import { COMMANDS } from './constants';

const TRUST_REQUIRED_COMMANDS = new Set<string>([
  COMMANDS.OPEN_CONTROL_CENTER,
  COMMANDS.BUILD_HAP,
  COMMANDS.RUN_ON_DEVICE,
  COMMANDS.CLEAN,
  COMMANDS.VIEW_DEVICES,
  COMMANDS.SELECT_DEVICE,
  COMMANDS.USE_DEVICE,
  COMMANDS.INSTALL_HAP,
  COMMANDS.VIEW_LOGS,
  COMMANDS.OPEN_WEBVIEW_DEVTOOLS,
  COMMANDS.MANAGE_DEPS,
  COMMANDS.UI_INSPECTOR,
  COMMANDS.TAKE_SCREENSHOT,
  COMMANDS.BUILD_AND_RUN,
  COMMANDS.LAUNCH_EMULATOR_AND_RUN,
  COMMANDS.TERMINAL_BUILD_RUN,
  COMMANDS.STOP_APP,
  COMMANDS.DEBUG_APP,
  COMMANDS.DEVICE_MIRROR,
  COMMANDS.CONNECT_WIFI_DEVICE,
  COMMANDS.LAUNCH_EMULATOR,
  COMMANDS.STOP_EMULATOR,
  COMMANDS.CHECK_ENVIRONMENT,
]);

export function commandRequiresWorkspaceTrust(commandId: string): boolean {
  return TRUST_REQUIRED_COMMANDS.has(commandId);
}

export function isWorkspaceTrustedForRiskyCommand(commandId: string): boolean {
  return !commandRequiresWorkspaceTrust(commandId) || vscode.workspace.isTrusted;
}

export async function ensureWorkspaceTrust(commandId: string): Promise<boolean> {
  if (isWorkspaceTrustedForRiskyCommand(commandId)) {
    return true;
  }

  const action = await vscode.window.showWarningMessage(
    'Restricted Mode 已阻止此命令，因为它会执行本地工具或访问连接设备。信任当前工作区后再继续。',
    'Manage Workspace Trust',
  );

  if (action === 'Manage Workspace Trust') {
    await vscode.commands.executeCommand('workbench.trust.manage');
  }

  return false;
}
