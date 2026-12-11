import * as vscode from 'vscode';
import JSON5 from 'json5';
import { getPreferredWorkspaceFolder } from '../utils/workspace';
import {
  compareHarmonyApiVersions,
  detectHarmonySdkFromBuildProfile,
  getHarmonyReleaseByApi,
  parseProjectSdk,
  type DetectedHarmonySdk,
  type ProjectSdkSelection,
} from '../utils/harmonySdk';
import { INDEX_EXCLUDE_GLOB } from '../utils/indexing';
import { getDecorators, getComponents } from '../utils/metadata';
import { findOnWillApplyThemeUsages, findWithThemeUsages, hasComponentV2Decorator } from '../language/withThemeDiagnostics';

export interface CompatIssue {
  message: string;
  severity: 'error' | 'warning' | 'info';
  file?: string;
  line?: number;
}

export async function checkApiCompatibility(): Promise<void> {
  const folder = getPreferredWorkspaceFolder();
  if (!folder) {
    vscode.window.showWarningMessage('No workspace folder open.');
    return;
  }

  const issues: CompatIssue[] = [];
  const selection = await selectProjectSdk(folder.uri);
  if (!selection) return;
  for (const message of selection.errors) {
    issues.push({ severity: 'warning', message: `${message} Version-dependent checks were skipped.`, file: 'build-profile.json5' });
  }
  const valid = selection.errors.length === 0;
  if (valid) checkSdkOrder(selection, issues);
  const { compileSdkVersion: compile, targetSdkVersion: target, compatibleSdkVersion: minimum } = selection.versions;
  if (valid && !minimum) {
    issues.push({ severity: 'info', message: 'compatibleSdkVersion is not configured. Minimum-runtime API checks were skipped; targetSdkVersion does not establish runtime support.', file: 'build-profile.json5' });
  }
  if (valid && !compile) {
    issues.push({ severity: 'info', message: 'compileSdkVersion is not configured. The SDK supplied by the installed build toolchain was not inspected; compile-time API checks were skipped.', file: 'build-profile.json5' });
  }

  const hvigorIssues = await checkHvigorConfig(folder.uri, valid ? (compile ?? target ?? minimum)?.apiLevel ?? null : null);
  issues.push(...hvigorIssues);

  const etsFiles = await vscode.workspace.findFiles(
    new vscode.RelativePattern(folder, '**/*.ets'),
    INDEX_EXCLUDE_GLOB,
    100,
  );
  for (const file of etsFiles) {
    const relativePath = vscode.workspace.asRelativePath(file);
    let text: string;
    try {
      text = await readCurrentText(file);
    } catch {
      issues.push({ severity: 'warning', message: 'Unable to read this file; its API checks were skipped.', file: relativePath });
      continue;
    }
    const lines = text.split('\n');

    if (valid) {
      // targetSdkVersion selects platform behavior, not the oldest supported runtime.
      // Runtime warnings remain advisory because source-level version guards are not evaluated.
      for (const sdk of [compile, minimum]) {
        if (!sdk?.apiLevel) continue;
        const findings: CompatIssue[] = [];
        checkDecoratorsCompat(lines, relativePath, sdk.apiLevel, findings);
        checkComponentsCompat(lines, relativePath, sdk.apiLevel, findings);
        checkWithThemeV2Compat(text, relativePath, sdk.apiLevel, findings);
        checkOnWillApplyThemeV2Compat(text, relativePath, sdk.apiLevel, findings);
        for (const finding of findings) {
          finding.message = finding.message.replace(`当前项目目标为 API ${sdk.apiLevel}`, `${sdk.field} = ${sdk.rawValue}`);
          finding.severity = sdk === compile ? 'error' : 'warning';
          if (sdk === minimum) finding.message += ' 请核实低版本运行时的可用性判断或回退逻辑；静态扫描未验证这些保护。';
          issues.push(finding);
        }
      }
    }

    checkV1V2Mixing(text, relativePath, issues);
  }

  showResults(issues, selection);
}

async function readCurrentText(uri: vscode.Uri): Promise<string> {
  const open = vscode.workspace.textDocuments.find(document => document.uri.toString() === uri.toString());
  return open?.getText() ?? Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
}

async function selectProjectSdk(rootUri: vscode.Uri): Promise<ProjectSdkSelection | undefined> {
  try {
    const text = await readCurrentText(vscode.Uri.joinPath(rootUri, 'build-profile.json5'));
    const initial = parseProjectSdk(text);
    let parsed;
    try { parsed = JSON5.parse(text); } catch { return initial; }
    const products = (parsed?.app !== undefined ? parsed.app : parsed)?.products;
    if (!Array.isArray(products) || products.length <= 1) return initial;
    const names = products.map(product => product?.name);
    if (!names.every(name => typeof name === 'string' && name.length > 0) || new Set(names).size !== names.length) {
      return { versions: {}, errors: ['Each product must have a unique, non-empty name before SDK compatibility can be checked.'] };
    }
    const product = await vscode.window.showQuickPick(names as string[], { placeHolder: 'Select the product to check API compatibility' });
    return product === undefined ? undefined : parseProjectSdk(text, product);
  } catch {
    return { versions: {}, errors: ['Unable to read build-profile.json5.'] };
  }
}

function checkSdkOrder(selection: ProjectSdkSelection, issues: CompatIssue[]): void {
  const versions = ['compatibleSdkVersion', 'targetSdkVersion', 'compileSdkVersion'] as const;
  const configured = versions.map(field => selection.versions[field]).filter(sdk => sdk?.version !== null && sdk !== undefined);
  for (let index = 1; index < configured.length; index++) {
    const lower = configured[index - 1]!;
    const upper = configured[index]!;
    if (compareHarmonyApiVersions(lower.version!, upper.version!) > 0) {
      issues.push({ severity: 'error', file: 'build-profile.json5', message: `${lower.field} (${lower.rawValue}) must not exceed ${upper.field} (${upper.rawValue}).` });
    }
  }
}

function checkDecoratorsCompat(
  lines: string[],
  filePath: string,
  apiVersion: number,
  issues: CompatIssue[],
): void {
  for (const dec of getDecorators()) {
    if (dec.minApi <= apiVersion) continue;
    for (let i = 0; i < lines.length; i++) {
      if (new RegExp(`${dec.name}(?![\\w$])`).test(lines[i])) {
        const migration = dec.migration
          ? ` 迁移建议: 使用 ${dec.migration.to} 替代。`
          : '';
        issues.push({
          message: `${dec.name} 需要 API ${dec.minApi}+，当前项目目标为 API ${apiVersion}。${migration}`,
          severity: 'error',
          file: filePath,
          line: i + 1,
        });
        break;
      }
    }
  }
}

function checkComponentsCompat(
  lines: string[],
  filePath: string,
  apiVersion: number,
  issues: CompatIssue[],
): void {
  for (const comp of getComponents()) {
    if (comp.minApi <= apiVersion) continue;
    const re = new RegExp(`\\b${comp.name}\\b`);
    for (let i = 0; i < lines.length; i++) {
      if (re.test(lines[i])) {
        issues.push({
          message: `${comp.name} 需要 API ${comp.minApi}+，当前项目目标为 API ${apiVersion}。`,
          severity: 'warning',
          file: filePath,
          line: i + 1,
        });
        break;
      }
    }
  }
}

function checkWithThemeV2Compat(
  text: string,
  filePath: string,
  apiVersion: number,
  issues: CompatIssue[],
): void {
  if (apiVersion >= 16 || !hasComponentV2Decorator(text)) {
    return;
  }

  for (const usage of findWithThemeUsages(text)) {
    issues.push({
      message: `WithTheme 在 V2 状态管理组件中需要 API 16+，当前项目目标为 API ${apiVersion}。`,
      severity: 'warning',
      file: filePath,
      line: usage.line + 1,
    });
    break;
  }
}

function checkOnWillApplyThemeV2Compat(
  text: string,
  filePath: string,
  apiVersion: number,
  issues: CompatIssue[],
): void {
  if (apiVersion >= 16 || !hasComponentV2Decorator(text)) {
    return;
  }

  for (const usage of findOnWillApplyThemeUsages(text)) {
    issues.push({
      message: `onWillApplyTheme 在 V2 状态管理组件中需要 API 16+，当前项目目标为 API ${apiVersion}。`,
      severity: 'warning',
      file: filePath,
      line: usage.line + 1,
    });
    break;
  }
}

function checkV1V2Mixing(text: string, filePath: string, issues: CompatIssue[]): void {
  const v1Decorators = getDecorators().filter(d => d.stateModel === 'v1');
  const v2Decorators = getDecorators().filter(d => d.stateModel === 'v2');
  const hasV1 = v1Decorators.some(d => new RegExp(`${d.name}(?![\\w$])`).test(text));
  const hasV2 = v2Decorators.some(d => new RegExp(`${d.name}(?![\\w$])`).test(text));
  if (hasV1 && hasV2) {
    issues.push({
      message: '同一文件中混用了 V1 和 V2 装饰器，建议统一迁移到 V2。运行 "HarmonyOS: Migrate V1 → V2 Decorators" 一键迁移。',
      severity: 'warning',
      file: filePath,
    });
  }
}

function showResults(issues: CompatIssue[], selection: ProjectSdkSelection): void {
  const sdkSummary = Object.values(selection.versions).map(sdk => formatTargetSdkSummary(sdk)).join('; ') || 'unknown SDK versions';
  if (issues.length === 0) {
    vscode.window.showInformationMessage(`No known-rule compatibility issues found in scanned files (maximum 100). ${sdkSummary}. This does not verify all SDK APIs or runtime guards.`);
    return;
  }

  const channel = vscode.window.createOutputChannel('HarmonyOS Compatibility');
  channel.clear();
  channel.appendLine(`=== HarmonyOS API Compatibility Check ===`);
  channel.appendLine(`Product: ${selection.productName ?? '(root configuration)'}`);
  channel.appendLine(`SDK versions: ${sdkSummary}`);
  channel.appendLine('Scope: known metadata rules, maximum 100 source files; runtime guards and full SDK API coverage are not verified.');
  channel.appendLine(`Issues found: ${issues.length}`);
  channel.appendLine('');

  const errors = issues.filter(i => i.severity === 'error');
  const warnings = issues.filter(i => i.severity === 'warning');
  const infos = issues.filter(i => i.severity === 'info');

  if (errors.length) {
    channel.appendLine(`--- ERRORS (${errors.length}) ---`);
    for (const issue of errors) {
      const loc = issue.file ? `${issue.file}${issue.line ? `:${issue.line}` : ''}: ` : '';
      channel.appendLine(`  [ERROR] ${loc}${issue.message}`);
    }
    channel.appendLine('');
  }

  if (warnings.length) {
    channel.appendLine(`--- WARNINGS (${warnings.length}) ---`);
    for (const issue of warnings) {
      const loc = issue.file ? `${issue.file}${issue.line ? `:${issue.line}` : ''}: ` : '';
      channel.appendLine(`  [WARN] ${loc}${issue.message}`);
    }
    channel.appendLine('');
  }

  if (infos.length) {
    channel.appendLine(`--- INFO (${infos.length}) ---`);
    for (const issue of infos) {
      const loc = issue.file ? `${issue.file}${issue.line ? `:${issue.line}` : ''}: ` : '';
      channel.appendLine(`  [INFO] ${loc}${issue.message}`);
    }
    channel.appendLine('');
  }

  channel.show();

  vscode.window.showWarningMessage(
    `Found ${errors.length} error(s), ${warnings.length} warning(s), ${infos.length} info(s). See Output panel.`
  );
}

export async function detectApiVersion(rootUri: vscode.Uri): Promise<number | null> {
  const target = await detectApiTarget(rootUri);
  return target?.apiLevel ?? null;
}

export async function detectApiTarget(rootUri: vscode.Uri): Promise<DetectedHarmonySdk | null> {
  try {
    const buildProfile = vscode.Uri.joinPath(rootUri, 'build-profile.json5');
    const content = await vscode.workspace.fs.readFile(buildProfile);
    const text = Buffer.from(content).toString('utf8');
    return detectHarmonySdkFromBuildProfile(text);
  } catch {
    return null;
  }
}

async function checkHvigorConfig(rootUri: vscode.Uri, apiVersion: number | null): Promise<CompatIssue[]> {
  const issues: CompatIssue[] = [];

  try {
    const configUri = vscode.Uri.joinPath(rootUri, 'hvigor', 'hvigor-config.json5');
    const content = await vscode.workspace.fs.readFile(configUri);
    const text = Buffer.from(content).toString('utf8');

    if (apiVersion && apiVersion >= 12) {
      if (!text.includes('modelVersion')) {
        issues.push({
          message: 'hvigor-config.json5 is missing "modelVersion" field (required for API 12+). Add a semver value such as "5.0.0".',
          severity: 'warning',
          file: 'hvigor/hvigor-config.json5',
        });
      } else {
        const versionMatch = text.match(/["']?modelVersion["']?\s*[:=]\s*["']([^"']+)["']/);
        if (versionMatch && !/^\d+\.\d+\.\d+$/.test(versionMatch[1])) {
          issues.push({
            message: `modelVersion "${versionMatch[1]}" is not a valid semantic version. Confirm it against your installed hvigor toolchain.`,
            severity: 'warning',
            file: 'hvigor/hvigor-config.json5',
          });
        }
      }

      if (text.includes('hvigorVersion')) {
        issues.push({
          message: '"hvigorVersion" in hvigor-config.json5 is deprecated for API 12+. Remove it and use "modelVersion" instead.',
          severity: 'info',
          file: 'hvigor/hvigor-config.json5',
        });
      }

      if (text.includes('@ohos/hvigor-ohos-plugin')) {
        issues.push({
          message: '"@ohos/hvigor-ohos-plugin" in dependencies is deprecated for API 12+. Remove it when using modelVersion.',
          severity: 'info',
          file: 'hvigor/hvigor-config.json5',
        });
      }
    }
  } catch {
    // hvigor-config.json5 doesn't exist, OK for some project types
  }

  return issues;
}

function formatTargetSdkSummary(targetSdk: DetectedHarmonySdk | null): string {
  if (!targetSdk) {
    return 'unknown API version';
  }

  const release = targetSdk.apiLevel ? getHarmonyReleaseByApi(targetSdk.apiLevel) : undefined;
  const apiPart = targetSdk.apiLevel ? `API ${targetSdk.apiLevel}` : 'unknown API';
  const releasePart = release ? `, ${release.label}` : '';
  return `${targetSdk.field} = ${targetSdk.rawValue} (${apiPart}${releasePart})`;
}
