import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { HarmonyProjectFileTracker } from '../src/project/fileTracker';
import { HarmonyEventBus } from '../src/core/eventBus';
import { ResourceIndexer } from '../src/resource/resourceIndexer';
import { INDEX_EXCLUDE_GLOB, isIndexableFile } from '../src/utils/indexing';
import { getAnalysisEngine, initializeAnalysisEngine, disposeAnalysisEngine } from '../src/analysis/engine';
import type { ResourceDocumentResult, TrackedFile } from '../src/analysis/types';

const root = '/workspace/demo';
const sourceResource = `${root}/entry/src/main/resources/base/element/string.json`;

function watchers(): Array<{ fireCreate(uri: vscode.Uri): void; fireChange(uri: vscode.Uri): void; fireDelete(uri: vscode.Uri): void }> {
  return (vscode as any).__getFileSystemWatchers();
}

describe('indexing filesystem events', () => {
  const disposables: vscode.Disposable[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    initializeAnalysisEngine({ extensionPath: '/unused', canUseNative: () => false });
    (vscode as any).__reset();
    vscode.workspace.workspaceFolders = [{ uri: vscode.Uri.file(root), name: 'demo', index: 0 }];
    vscode.workspace.findFiles = vi.fn(async () => []) as any;
  });

  afterEach(() => {
    disposables.splice(0).forEach((disposable) => disposable.dispose());
    disposeAnalysisEngine();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('ignores resource events from build outputs, caches and installed dependencies', async () => {
    disposables.push(new ResourceIndexer());
    for (const directory of ['build', '.hvigor', 'oh_modules', 'node_modules', '.git']) {
      const uri = vscode.Uri.file(`${root}/entry/${directory}/default/resources/base/element/string.json`);
      for (let i = 0; i < 500; i += 1) {
        watchers()[0].fireCreate(uri);
        watchers()[0].fireChange(uri);
        watchers()[0].fireDelete(uri);
      }
      watchers()[1].fireCreate(vscode.Uri.file(`${root}/entry/${directory}/resources/base/media/icon.png`));
    }
    await vi.runAllTimersAsync();
    expect(vscode.workspace.findFiles).not.toHaveBeenCalled();
  });

  it('coalesces a resource edit burst into one refresh and uses the same exclusions for searches', async () => {
    disposables.push(new ResourceIndexer());
    for (let i = 0; i < 500; i += 1) {
      watchers()[0].fireChange(vscode.Uri.file(sourceResource));
    }
    expect(vscode.workspace.findFiles).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(vscode.workspace.findFiles).toHaveBeenCalledTimes(3);
    for (const [, exclude] of vi.mocked(vscode.workspace.findFiles).mock.calls) {
      expect(exclude).toBe(INDEX_EXCLUDE_GLOB);
    }
  });

  it('does not rescan project paths for content edits, but coalesces create and delete events', async () => {
    const bus = new HarmonyEventBus();
    const onChanged = vi.fn();
    bus.on('project:fileChanged', onChanged);
    const tracker = new HarmonyProjectFileTracker(vscode.Uri.file(root), bus);
    disposables.push(tracker, bus);
    await tracker.rebuild();
    vi.mocked(vscode.workspace.findFiles).mockClear();
    const source = vscode.Uri.file(`${root}/entry/src/main/ets/pages/Index.ets`);
    for (let i = 0; i < 500; i += 1) {
      watchers()[0].fireChange(source);
    }
    await vi.runAllTimersAsync();
    expect(onChanged).toHaveBeenCalledTimes(500);
    expect(vscode.workspace.findFiles).not.toHaveBeenCalled();

    for (let i = 0; i < 500; i += 1) {
      watchers()[0].fireCreate(source);
      watchers()[0].fireDelete(source);
    }
    await vi.advanceTimersByTimeAsync(200);
    expect(vscode.workspace.findFiles).toHaveBeenCalledTimes(1);
  });

  it('drops queued watcher refreshes when disposed', async () => {
    const indexer = new ResourceIndexer();
    const tracker = new HarmonyProjectFileTracker(vscode.Uri.file(root));
    disposables.push(indexer, tracker);
    watchers()[0].fireChange(vscode.Uri.file(sourceResource));
    watchers()[2].fireCreate(vscode.Uri.file(`${root}/entry/src/main/ets/pages/New.ets`));
    indexer.dispose();
    tracker.dispose();
    await vi.runAllTimersAsync();
    await Promise.all([indexer.rebuild(), tracker.rebuild()]);
    expect(vscode.workspace.findFiles).not.toHaveBeenCalled();
  });

  it('does not publish or restart scans that finish after disposal', async () => {
    let finish!: (files: vscode.Uri[]) => void;
    vscode.workspace.findFiles = vi.fn(() => new Promise<vscode.Uri[]>((resolve) => { finish = resolve; })) as any;
    const indexer = new ResourceIndexer();
    disposables.push(indexer);
    const onUpdated = vi.fn();
    indexer.onDidUpdate(onUpdated);
    const first = indexer.rebuild();
    await Promise.resolve();
    const queued = indexer.rebuild();
    indexer.dispose();
    finish([vscode.Uri.file(sourceResource)]);
    await Promise.all([first, queued]);
    expect(vscode.workspace.findFiles).toHaveBeenCalledTimes(1);
    expect(onUpdated).not.toHaveBeenCalled();
    expect(indexer.size).toBe(0);
  });

  it('excludes generated resources even if a search provider returns them', async () => {
    vscode.workspace.findFiles = vi.fn(async () => [
      vscode.Uri.file(`${root}/entry/build/default/resources/base/element/string.json`),
      vscode.Uri.file(`${root}/oh_modules/lib/resources/base/element/string.json`),
    ]) as any;
    vscode.workspace.fs.readFile = vi.fn(async () => Buffer.from('{"string":[{"name":"generated","value":"bad"}]}')) as any;
    const indexer = new ResourceIndexer();
    disposables.push(indexer);
    await indexer.rebuild();
    expect(indexer.size).toBe(0);
    expect(vscode.workspace.fs.readFile).not.toHaveBeenCalled();
  });

  it('discards resource analysis that finishes after its indexer is disposed', async () => {
    let finish!: (result: ResourceDocumentResult[]) => void;
    let started!: () => void;
    const analyzing = new Promise<void>(resolve => { started = resolve; });
    vi.spyOn(getAnalysisEngine(), 'parseResources').mockImplementation(() => {
      started();
      return new Promise(resolve => { finish = resolve; });
    });
    vscode.workspace.findFiles = vi.fn(async () => [vscode.Uri.file(sourceResource)]) as any;
    vscode.workspace.fs.readFile = vi.fn(async () => Buffer.from('{}')) as any;
    const indexer = new ResourceIndexer();
    disposables.push(indexer);
    const updated = vi.fn();
    indexer.onDidUpdate(updated);
    const rebuild = indexer.rebuild();
    await analyzing;
    indexer.dispose();
    finish([{ id: vscode.Uri.file(sourceResource).toString(), entries: [{ key: 'app.string.late', type: 'string', name: 'late' }] }]);
    await rebuild;
    expect(indexer.size).toBe(0);
    expect(updated).not.toHaveBeenCalled();
  });

  it('discards file classification that finishes after its tracker is disposed', async () => {
    let finish!: (result: TrackedFile[]) => void;
    let started!: () => void;
    const analyzing = new Promise<void>(resolve => { started = resolve; });
    vi.spyOn(getAnalysisEngine(), 'classifyFiles').mockImplementation(() => {
      started();
      return new Promise(resolve => { finish = resolve; });
    });
    const bus = new HarmonyEventBus();
    const updated = vi.fn();
    bus.on('project:indexUpdated', updated);
    const tracker = new HarmonyProjectFileTracker(vscode.Uri.file(root), bus);
    disposables.push(tracker, bus);
    const rebuild = tracker.rebuild();
    await analyzing;
    tracker.dispose();
    finish([{ path: `${root}/build-profile.json5`, kind: 'buildProfile' }]);
    await rebuild;
    expect(tracker.getIndex()).toBeUndefined();
    expect(updated).not.toHaveBeenCalled();
  });

  it('recovers after a failed background search without an unhandled rejection', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(vscode.workspace.findFiles).mockRejectedValueOnce(new Error('search failed'));
    const indexer = new ResourceIndexer();
    disposables.push(indexer);
    watchers()[0].fireChange(vscode.Uri.file(sourceResource));
    await vi.advanceTimersByTimeAsync(200);
    expect(warning).toHaveBeenCalledOnce();
    watchers()[0].fireChange(vscode.Uri.file(sourceResource));
    await vi.advanceTimersByTimeAsync(200);
    expect(vscode.workspace.findFiles).toHaveBeenCalledTimes(4);
  });

  it('matches exact directory components within the workspace on either platform', () => {
    expect(isIndexableFile('/workspace/build/demo', '/workspace/build/demo/entry/src/main/ets/building.ets')).toBe(true);
    expect(isIndexableFile(root, `${root}/entry/src/main/ets/building/Index.ets`)).toBe(true);
    expect(isIndexableFile('C:\\repo', 'C:\\repo\\entry\\.hvigor\\Cache.ets')).toBe(false);
    expect(isIndexableFile(root, '/workspace/demo-other/entry/Index.ets')).toBe(false);
  });
});
