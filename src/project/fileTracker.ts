import * as vscode from 'vscode';
import { HarmonyEventBus } from '../core/eventBus';
import { INDEX_EXCLUDE_GLOB, IndexRebuildScheduler } from '../utils/indexing';
import { getAnalysisEngine } from '../analysis/engine';
import { classifyHarmonyFile, normalizeFsPath } from '../analysis/typescriptEngine';
import type { TrackedFile, TrackedFileKind } from '../analysis/types';

export { classifyHarmonyFile, normalizeFsPath } from '../analysis/typescriptEngine';

export { TRACKED_FILE_KINDS } from '../analysis/types';

export type HarmonyTrackedFileKind = TrackedFileKind;
export type HarmonyFileChangeType = 'created' | 'changed' | 'deleted';

export type HarmonyTrackedFile = TrackedFile;

export interface HarmonyProjectFileIndex {
  rootPath: string;
  modules: string[];
  files: HarmonyTrackedFile[];
  counts: Record<HarmonyTrackedFileKind, number>;
}

const TRACKED_PATTERNS = [
  '**/*.ets',
  '**/oh-package.json5',
  '**/src/main/module.json5',
  'AppScope/app.json5',
  'build-profile.json5',
  'hvigor/hvigor-config.json5',
  'hvigorw',
  'hvigorw.bat',
  '**/src/main/resources/**',
] as const;

// One search request covers the same alternatives; final index ordering is
// independent of search order because summarizeTrackedFiles sorts by path.
const TRACKED_SEARCH_PATTERN = `{${TRACKED_PATTERNS.join(',')}}`;

export function createEmptyTrackedFileCounts(): Record<HarmonyTrackedFileKind, number> {
  return {
    arkts: 0,
    buildProfile: 0,
    ohPackage: 0,
    moduleJson: 0,
    appJson: 0,
    hvigorConfig: 0,
    hvigorScript: 0,
    resource: 0,
  };
}

export function summarizeTrackedFiles(rootPath: string, files: HarmonyTrackedFile[]): HarmonyProjectFileIndex {
  const deduped = new Map<string, HarmonyTrackedFile>();
  for (const file of files) {
    deduped.set(normalizeFsPath(file.path), {
      ...file,
      path: normalizeFsPath(file.path),
    });
  }

  const normalizedFiles = Array.from(deduped.values()).sort((a, b) => a.path.localeCompare(b.path));
  const counts = createEmptyTrackedFileCounts();
  const modules = new Set<string>();

  for (const file of normalizedFiles) {
    counts[file.kind] += 1;
    if (file.module) {
      modules.add(file.module);
    }
  }

  return {
    rootPath: normalizeFsPath(rootPath),
    modules: Array.from(modules).sort(),
    files: normalizedFiles,
    counts,
  };
}

export class HarmonyProjectFileTracker implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private index?: HarmonyProjectFileIndex;
  private readonly rebuildScheduler = new IndexRebuildScheduler((isCurrent) => this.scan(isCurrent));
  private disposed = false;
  private changeRevision = 0;
  private committedRevision = -1;

  constructor(
    private readonly rootUri: vscode.Uri,
    private readonly eventBus?: HarmonyEventBus,
  ) {
    for (const pattern of TRACKED_PATTERNS) {
      this.disposables.push(this.createWatcher(pattern));
    }
  }

  getIndex(): HarmonyProjectFileIndex | undefined {
    return this.index;
  }

  async rebuild(): Promise<HarmonyProjectFileIndex> {
    if (this.disposed) return this.index ?? summarizeTrackedFiles(this.rootUri.fsPath, []);
    this.changeRevision += 1;
    // Finishing an invalidated scan must not satisfy callers waiting for a fresh index.
    do {
      await this.rebuildScheduler.request();
    } while (!this.disposed && this.committedRevision !== this.changeRevision);
    return this.index ?? summarizeTrackedFiles(this.rootUri.fsPath, []);
  }

  private async scan(isScheduledCurrent: () => boolean): Promise<void> {
    const revision = this.changeRevision;
    const isCurrent = () => isScheduledCurrent() && revision === this.changeRevision;
    const paths = new Map<string, string>();

    const matches = await vscode.workspace.findFiles(
      new vscode.RelativePattern(this.rootUri, TRACKED_SEARCH_PATTERN),
      INDEX_EXCLUDE_GLOB
    );
    if (!isCurrent()) {
      return;
    }
    for (const uri of matches) {
      const key = normalizeFsPath(uri.fsPath);
      if (!paths.has(key)) paths.set(key, uri.fsPath);
    }

    let files: HarmonyTrackedFile[];
    try {
      files = await getAnalysisEngine().classifyFiles(this.rootUri.fsPath, Array.from(paths.values()));
    } catch (error) {
      if (!isCurrent()) return;
      throw error;
    }
    if (!isCurrent()) {
      return;
    }

    // Keep locale-sensitive ordering in the host so changing engines cannot reorder the tree.
    this.index = summarizeTrackedFiles(this.rootUri.fsPath, files);
    this.committedRevision = revision;
    this.eventBus?.emit('project:indexUpdated', this.index);
  }

  dispose(): void {
    this.disposed = true;
    this.rebuildScheduler.dispose();
    this.disposables.forEach((disposable) => disposable.dispose());
  }

  private createWatcher(pattern: string): vscode.FileSystemWatcher {
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(this.rootUri, pattern));
    watcher.onDidCreate((uri) => void this.handleFileEvent('created', uri));
    watcher.onDidChange((uri) => void this.handleFileEvent('changed', uri));
    watcher.onDidDelete((uri) => void this.handleFileEvent('deleted', uri));
    return watcher;
  }

  private handleFileEvent(change: HarmonyFileChangeType, uri: vscode.Uri): void {
    if (this.disposed) {
      return;
    }
    const tracked = classifyHarmonyFile(this.rootUri.fsPath, uri.fsPath);
    if (!tracked) {
      return;
    }
    const refreshPaths = change !== 'changed' || !this.index;
    if (refreshPaths) this.changeRevision += 1;

    this.eventBus?.emit('project:fileChanged', {
      file: tracked.path,
      kind: tracked.kind,
      change,
      module: tracked.module,
    });

    if (tracked.kind === 'buildProfile' || tracked.kind === 'ohPackage' || tracked.kind === 'moduleJson' || tracked.kind === 'appJson') {
      this.eventBus?.emit('project:configChanged', {
        file: tracked.path,
        type: tracked.kind,
      });
    }

    // This index stores paths and kinds; editing contents cannot change either.
    if (refreshPaths) {
      this.rebuildScheduler.schedule();
    }
  }
}
