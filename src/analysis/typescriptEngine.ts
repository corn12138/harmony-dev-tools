import { CONFIG_FILES, ETS_EXTENSION } from '../utils/constants';
import { isIndexableFile } from '../utils/indexing';
import {
  AnalysisDisposedError, type AnalysisBackend, type AnalysisEngine, type OperationBackend,
  type ResourceDocument, type ResourceDocumentResult, type TrackedFile,
} from './types';

export function normalizeFsPath(fsPath: string): string {
  return fsPath.replace(/\\/g, '/').replace(/\/+$/, '');
}

export function classifyHarmonyFile(rootPath: string, fsPath: string): TrackedFile | undefined {
  const normalizedRoot = normalizeFsPath(rootPath);
  const normalizedFile = normalizeFsPath(fsPath);
  if (!isIndexableFile(normalizedRoot, normalizedFile)) return undefined;
  const relativePath = normalizedFile.slice(normalizedRoot.length + 1);
  if (!relativePath) return undefined;
  if (relativePath === CONFIG_FILES.BUILD_PROFILE) return { path: normalizedFile, kind: 'buildProfile' };
  if (relativePath === CONFIG_FILES.OH_PACKAGE) return { path: normalizedFile, kind: 'ohPackage' };
  if (relativePath === `AppScope/${CONFIG_FILES.APP_JSON}`) return { path: normalizedFile, kind: 'appJson' };
  if (relativePath === `hvigor/${CONFIG_FILES.HVIGOR_CONFIG}`) return { path: normalizedFile, kind: 'hvigorConfig' };
  if (relativePath === 'hvigorw' || relativePath === 'hvigorw.bat') return { path: normalizedFile, kind: 'hvigorScript' };
  const parts = relativePath.split('/');
  const moduleName = parts[0];
  if (parts.length >= 2 && parts[1] === CONFIG_FILES.OH_PACKAGE) {
    return { path: normalizedFile, kind: 'ohPackage', module: moduleName };
  }
  if (parts.length >= 4 && parts[1] === 'src' && parts[2] === 'main' && parts[3] === CONFIG_FILES.MODULE_JSON) {
    return { path: normalizedFile, kind: 'moduleJson', module: moduleName };
  }
  if (parts.length >= 5 && parts[1] === 'src' && parts[2] === 'main' && parts[3] === 'ets' && normalizedFile.endsWith(ETS_EXTENSION)) {
    return { path: normalizedFile, kind: 'arkts', module: moduleName };
  }
  if (parts.length >= 5 && parts[1] === 'src' && parts[2] === 'main' && parts[3] === 'resources') {
    return { path: normalizedFile, kind: 'resource', module: moduleName };
  }
  return undefined;
}

export function parseResourceDocument(document: ResourceDocument): ResourceDocumentResult {
  const result: ResourceDocumentResult = { id: document.id, entries: [] };
  try {
    const json = JSON.parse(document.content);
    const entries = json[document.type] ?? [];
    // Keep per-file partial results: an invalid later entry must not erase resources
    // already accepted by the established parser, including its JS coercion behavior.
    for (const entry of entries) {
      result.entries.push({
        key: `app.${document.type}.${entry.name}`,
        type: document.type,
        name: entry.name,
        value: entry.value,
      });
    }
  } catch {
    // Invalid JSON or an unsupported entry shape ends this file only.
  }
  return result;
}

export class TypeScriptAnalysisEngine implements AnalysisEngine {
  private disposed = false;
  lastOperationBackend: OperationBackend | undefined;

  get backend(): AnalysisBackend { return this.disposed ? 'disposed' : 'typescript'; }

  async classifyFiles(rootPath: string, paths: readonly string[]): Promise<TrackedFile[]> {
    this.assertActive();
    this.lastOperationBackend = 'typescript';
    return paths.map(file => classifyHarmonyFile(rootPath, file)).filter((file): file is TrackedFile => file !== undefined);
  }

  async parseResources(documents: readonly ResourceDocument[]): Promise<ResourceDocumentResult[]> {
    this.assertActive();
    this.lastOperationBackend = 'typescript';
    return documents.map(parseResourceDocument);
  }

  dispose(): void { this.disposed = true; }

  private assertActive(): void {
    if (this.disposed) throw new AnalysisDisposedError();
  }
}
