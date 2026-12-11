import * as vscode from 'vscode';
import * as path from 'path';
import { INDEX_EXCLUDE_GLOB, IndexRebuildScheduler, isIndexableFile } from '../utils/indexing';
import { getAnalysisEngine } from '../analysis/engine';
import type { ResourceDocument } from '../analysis/types';

export interface ResourceEntry {
  /** e.g. 'app.string.hello_world' */
  key: string;
  /** e.g. 'string', 'media', 'color', 'float' */
  type: string;
  /** Resource name */
  name: string;
  /** File URI containing this resource */
  fileUri: vscode.Uri;
  /** Value (for string/color/float; undefined for media) */
  value?: unknown;
}

interface ResourceFile {
  uri: vscode.Uri;
  type: string;
  element: boolean;
}

export class ResourceIndexer implements vscode.Disposable {
  private resources = new Map<string, ResourceEntry>();
  private files: ResourceFile[] = [];
  private fileIds = new Set<string>();
  private parsedFiles = new Map<string, ResourceEntry[]>();
  private readonly invalidatedFiles = new Set<string>();
  private foldersKey = '';
  private inventoryDirty = true;
  private forceRead = true;
  private changeRevision = 0;
  private committedRevision = -1;
  private disposed = false;
  private disposables: vscode.Disposable[] = [];
  private _onDidUpdate = new vscode.EventEmitter<void>();
  private initialized = false;
  private initializing?: Promise<void>;
  private readonly rebuildScheduler = new IndexRebuildScheduler((isCurrent) => this.scan(isCurrent));
  readonly onDidUpdate = this._onDidUpdate.event;

  constructor() {
    // Watch resource files
    const watcher = vscode.workspace.createFileSystemWatcher('**/resources/**/*.json');
    watcher.onDidChange((uri) => this.scheduleRebuild(uri, false));
    watcher.onDidCreate((uri) => this.scheduleRebuild(uri, true));
    watcher.onDidDelete((uri) => this.scheduleRebuild(uri, true));
    this.disposables.push(watcher, this._onDidUpdate);

    // Watch media files
    const mediaWatcher = vscode.workspace.createFileSystemWatcher('**/resources/**/media/*');
    mediaWatcher.onDidCreate((uri) => this.scheduleRebuild(uri, true));
    mediaWatcher.onDidDelete((uri) => this.scheduleRebuild(uri, true));
    this.disposables.push(mediaWatcher);
    this.disposables.push(vscode.workspace.onDidChangeWorkspaceFolders(() => {
      if (this.disposed) return;
      this.changeRevision += 1;
      this.inventoryDirty = true;
      this.rebuildScheduler.schedule();
    }));
  }

  async rebuild(): Promise<void> {
    if (this.disposed) return;
    // Explicit refresh also recovers changes missed by filesystem watchers.
    this.forceRead = true;
    this.inventoryDirty = true;
    this.changeRevision += 1;
    // A watcher can invalidate an active scan before its debounced request starts.
    // Explicit callers still need a committed snapshot, not completion of that abandoned scan.
    do {
      await this.rebuildScheduler.request();
    } while (!this.disposed && this.committedRevision !== this.changeRevision);
  }

  private scheduleRebuild(uri: vscode.Uri, inventoryChanged: boolean): void {
    if (this.disposed) return;
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    if (folder && isIndexableFile(folder.uri.fsPath, uri.fsPath)) {
      // Invalidate candidates immediately; the debounce timer only delays starting work.
      this.changeRevision += 1;
      this.invalidatedFiles.add(uri.toString());
      if (inventoryChanged || !this.fileIds.has(uri.toString())) {
        this.inventoryDirty = true;
      }
      this.rebuildScheduler.schedule();
    }
  }

  private async scan(isScheduledCurrent: () => boolean): Promise<void> {
    const revision = this.changeRevision;
    const isCurrent = () => isScheduledCurrent() && revision === this.changeRevision;
    const folders = vscode.workspace.workspaceFolders ?? [];
    const foldersKey = folders.map((folder) => folder.uri.toString()).join('\0');
    const files = this.inventoryDirty || foldersKey !== this.foldersKey
      ? await this.discoverFiles(folders, isCurrent)
      : this.files;
    if (!files || !isCurrent()) return;

    const parsedFiles = new Map<string, ResourceEntry[]>();
    const toRead: vscode.Uri[] = [];
    for (const file of files) {
      if (!file.element) continue;
      const id = file.uri.toString();
      const cached = this.parsedFiles.get(id);
      if (!this.forceRead && !this.invalidatedFiles.has(id) && cached !== undefined) {
        parsedFiles.set(id, cached);
      } else {
        toRead.push(file.uri);
      }
    }
    await this.indexElementFiles(toRead, parsedFiles, isCurrent);
    if (!isCurrent()) return;

    const nextResources = new Map<string, ResourceEntry>();
    // Replaying discovery order preserves last-wins duplicates even when the edited
    // document precedes an unchanged document that owns the same resource key.
    for (const file of files) {
      if (file.element) {
        for (const entry of parsedFiles.get(file.uri.toString()) ?? []) {
          nextResources.set(entry.key, { ...entry });
        }
      } else {
        const name = path.basename(file.uri.fsPath, path.extname(file.uri.fsPath));
        const key = `app.${file.type}.${name}`;
        nextResources.set(key, { key, type: file.type, name, fileUri: file.uri });
      }
    }

    if (!isCurrent() || foldersKey !== (vscode.workspace.workspaceFolders ?? [])
      .map((folder) => folder.uri.toString()).join('\0')) return;
    this.resources = nextResources;
    this.files = files;
    this.fileIds = new Set(files.map((file) => file.uri.toString()));
    this.parsedFiles = parsedFiles;
    this.foldersKey = foldersKey;
    this.invalidatedFiles.clear();
    this.inventoryDirty = false;
    this.forceRead = false;
    this.committedRevision = revision;
    this.initialized = true;
    this._onDidUpdate.fire();
  }

  private async discoverFiles(folders: readonly vscode.WorkspaceFolder[], isCurrent: () => boolean): Promise<ResourceFile[] | undefined> {
    const files: ResourceFile[] = [];
    for (const folder of folders) {
      // Scan element JSON files (string.json, color.json, float.json, etc.)
      const elementFiles = await vscode.workspace.findFiles(
        new vscode.RelativePattern(folder, '**/resources/base/element/*.json'),
        INDEX_EXCLUDE_GLOB
      );
      if (!isCurrent()) {
        return;
      }
      for (const uri of elementFiles) {
        if (isIndexableFile(folder.uri.fsPath, uri.fsPath)) {
          files.push({ uri, type: path.basename(uri.fsPath, '.json'), element: true });
        }
      }

      // Scan media directory
      const mediaFiles = await vscode.workspace.findFiles(
        new vscode.RelativePattern(folder, '**/resources/base/media/*'),
        INDEX_EXCLUDE_GLOB
      );
      if (!isCurrent()) {
        return;
      }
      for (const uri of mediaFiles) {
        if (!isIndexableFile(folder.uri.fsPath, uri.fsPath)) {
          continue;
        }
        files.push({ uri, type: 'media', element: false });
      }

      // Scan profile directory
      const profileFiles = await vscode.workspace.findFiles(
        new vscode.RelativePattern(folder, '**/resources/base/profile/*.json'),
        INDEX_EXCLUDE_GLOB
      );
      if (!isCurrent()) {
        return;
      }
      for (const uri of profileFiles) {
        if (!isIndexableFile(folder.uri.fsPath, uri.fsPath)) {
          continue;
        }
        files.push({ uri, type: 'profile', element: false });
      }
    }
    return files;
  }

  async ensureInitialized(): Promise<void> {
    if (this.initialized) {
      return;
    }

    if (!this.initializing) {
      const rebuildPromise = this.rebuild();
      let trackedPromise: Promise<void>;
      trackedPromise = rebuildPromise.finally(() => {
        if (this.initializing === trackedPromise) {
          this.initializing = undefined;
        }
      });
      this.initializing = trackedPromise;
    }

    await this.initializing;
  }

  private async indexElementFiles(
    uris: vscode.Uri[],
    target: Map<string, ResourceEntry[]>,
    isCurrent: () => boolean,
  ): Promise<void> {
    let documents: ResourceDocument[] = [];
    let bytes = 0;
    const byId = new Map(uris.map(uri => [uri.toString(), uri]));
    const flush = async () => {
      if (!documents.length || !isCurrent()) return;
      const batch = documents;
      documents = [];
      bytes = 0;
      try {
        const results = await getAnalysisEngine().parseResources(batch);
        if (!isCurrent()) return;
        for (const result of results) {
          const fileUri = byId.get(result.id);
          if (fileUri) target.set(result.id, result.entries.map((entry) => ({ ...entry, fileUri })));
        }
      } catch (error) {
        if (!isCurrent()) return;
        throw error;
      }
    };
    for (const uri of uris) {
      if (!isCurrent()) return;
      let content: string;
      try {
        content = Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
      } catch {
        // No successful cache entry means the next refresh retries a transient read failure.
        continue;
      }
      if (!isCurrent()) return;
      documents.push({ id: uri.toString(), type: path.basename(uri.fsPath, '.json'), content });
      bytes += Buffer.byteLength(content);
      // Batching avoids per-file IPC while bounding additional retained source text.
      if (documents.length >= 32 || bytes >= 512 * 1024) await flush();
    }
    await flush();
  }

  getAll(): ResourceEntry[] {
    return Array.from(this.resources.values());
  }

  get(key: string): ResourceEntry | undefined {
    return this.resources.get(key);
  }

  getByType(type: string): ResourceEntry[] {
    return this.getAll().filter((r) => r.type === type);
  }

  has(key: string): boolean {
    return this.resources.has(key);
  }

  get size(): number {
    return this.resources.size;
  }

  dispose(): void {
    this.disposed = true;
    this.rebuildScheduler.dispose();
    this.disposables.forEach((d) => d.dispose());
    this.resources.clear();
    this.files = [];
    this.fileIds.clear();
    this.parsedFiles.clear();
    this.invalidatedFiles.clear();
    this.initialized = false;
    this.initializing = undefined;
    if (_instance === this) {
      _instance = undefined;
    }
  }
}

/** Singleton — lazily created on first use */
let _instance: ResourceIndexer | undefined;

export function getResourceIndexer(): ResourceIndexer {
  if (!_instance) {
    _instance = new ResourceIndexer();
  }
  return _instance;
}

export function disposeResourceIndexer(): void {
  _instance?.dispose();
}
