import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { initializeAnalysisEngine, disposeAnalysisEngine, getAnalysisEngine } from '../src/analysis/engine';
import { classifyHarmonyFile, parseResourceDocument } from '../src/analysis/typescriptEngine';
import type { ResourceDocument, ResourceDocumentResult, TrackedFile } from '../src/analysis/types';
import { ResourceIndexer } from '../src/resource/resourceIndexer';
import { HarmonyProjectFileTracker } from '../src/project/fileTracker';
import { HarmonyEventBus } from '../src/core/eventBus';

const root = '/workspace/demo';
const first = `${root}/entry/src/main/resources/base/element/string.json`;
const second = `${root}/feature/src/main/resources/base/element/string.json`;

function document(value: string, name = 'title'): string {
  return JSON.stringify({ string: [{ name, value }] });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function watchers(): any[] {
  return (vscode as any).__getFileSystemWatchers();
}

describe.each(['typescript', 'native'] as const)('incremental resources through %s engine', (backend) => {
  let indexer: ResourceIndexer;
  let nativeEnabled: boolean;
  let onFoldersChanged: () => void;
  const contents = new Map<string, string>();
  const unreadable = new Set<string>();

  beforeEach(() => {
    vi.useFakeTimers();
    (vscode as any).__reset();
    contents.clear();
    unreadable.clear();
    nativeEnabled = backend === 'native';
    initializeAnalysisEngine({
      extensionPath: '/unused',
      canUseNative: () => nativeEnabled,
      nativeAvailable: () => true,
      createNativeClient: () => ({
        classifyFiles: async (base, paths) => paths.map((file) => classifyHarmonyFile(base, file)).filter((file) => file !== undefined),
        parseResources: async (documents) => documents.map(parseResourceDocument),
        dispose: vi.fn(),
      }),
    });
    vscode.workspace.workspaceFolders = [{ uri: vscode.Uri.file(root), name: 'demo', index: 0 }];
    vi.spyOn(vscode.workspace, 'onDidChangeWorkspaceFolders').mockImplementation((listener: any) => {
      onFoldersChanged = () => listener({ added: [], removed: [] });
      return { dispose() {} };
    });
    vscode.workspace.findFiles = vi.fn(async (pattern: any) => {
      const folder = pattern.base.uri ?? pattern.base;
      const category = pattern.pattern.includes('/element/') ? '/element/'
        : pattern.pattern.includes('/media/') ? '/media/' : '/profile/';
      return Array.from(contents.keys())
        .filter((file) => file.startsWith(`${folder.fsPath}/`) && file.includes(category))
        .map((file) => vscode.Uri.file(file));
    }) as any;
    vscode.workspace.fs.readFile = vi.fn(async (uri: vscode.Uri) => {
      if (unreadable.has(uri.fsPath) || !contents.has(uri.fsPath)) throw new Error('unavailable');
      return Buffer.from(contents.get(uri.fsPath)!);
    }) as any;
    indexer = new ResourceIndexer();
    contents.set(first, document('first'));
    contents.set(second, document('second', 'other'));
  });

  afterEach(() => {
    indexer.dispose();
    disposeAnalysisEngine();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  async function fire(file: string, event: 'fireChange' | 'fireCreate' | 'fireDelete' = 'fireChange'): Promise<void> {
    watchers()[0][event](vscode.Uri.file(file));
    await vi.advanceTimersByTimeAsync(200);
  }

  function clearIO(): void {
    vi.mocked(vscode.workspace.findFiles).mockClear();
    vi.mocked(vscode.workspace.fs.readFile).mockClear();
  }

  it('reads and parses only changed files without repeating discovery', async () => {
    await indexer.rebuild();
    clearIO();
    const parse = vi.spyOn(getAnalysisEngine(), 'parseResources');
    contents.set(first, document('edited'));
    await fire(first);
    expect(vscode.workspace.findFiles).not.toHaveBeenCalled();
    expect(vscode.workspace.fs.readFile).toHaveBeenCalledTimes(1);
    expect(parse).toHaveBeenCalledTimes(1);
    expect(parse.mock.calls[0][0].map((file) => file.id)).toEqual([vscode.Uri.file(first).toString()]);
    expect(indexer.get('app.string.title')?.value).toBe('edited');
    expect(indexer.get('app.string.other')?.value).toBe('second');
  });

  it('explicit rebuild rereads unchanged paths even when no watcher event arrives', async () => {
    await indexer.rebuild();
    clearIO();
    contents.set(first, document('unreported edit'));
    await indexer.rebuild();
    expect(vscode.workspace.findFiles).toHaveBeenCalledTimes(3);
    expect(vscode.workspace.fs.readFile).toHaveBeenCalledTimes(2);
    expect(indexer.get('app.string.title')?.value).toBe('unreported edit');
  });

  it('reuses unaffected files across create and delete while preserving last-wins order', async () => {
    contents.set(second, document('later'));
    await indexer.rebuild();
    clearIO();
    contents.set(first, document('earlier edited'));
    await fire(first);
    expect(indexer.get('app.string.title')?.value).toBe('later');
    contents.delete(second);
    clearIO();
    await fire(second, 'fireDelete');
    expect(vscode.workspace.findFiles).toHaveBeenCalledTimes(3);
    expect(vscode.workspace.fs.readFile).not.toHaveBeenCalled();
    expect(indexer.get('app.string.title')?.value).toBe('earlier edited');
    contents.set(second, document('recreated'));
    clearIO();
    await fire(second, 'fireCreate');
    expect(vscode.workspace.fs.readFile).toHaveBeenCalledTimes(1);
    expect(indexer.get('app.string.title')?.value).toBe('recreated');
  });

  it('keeps media and profile entries without reading them as JSON documents', async () => {
    const media = `${root}/entry/src/main/resources/base/media/logo.svg`;
    const profile = `${root}/entry/src/main/resources/base/profile/routes.json`;
    contents.set(media, 'not json');
    contents.set(profile, 'not json');
    await indexer.rebuild();
    clearIO();
    await fire(first);
    expect(indexer.get('app.media.logo')?.fileUri.fsPath).toBe(media);
    expect(indexer.get('app.profile.routes')?.fileUri.fsPath).toBe(profile);
    expect(vscode.workspace.fs.readFile).toHaveBeenCalledTimes(1);
    contents.delete(media);
    watchers()[1].fireDelete(vscode.Uri.file(media));
    await vi.advanceTimersByTimeAsync(200);
    expect(indexer.has('app.media.logo')).toBe(false);
    expect(indexer.has('app.profile.routes')).toBe(true);
  });

  it('retries read failures during a later unrelated edit and replaces invalid JSON on change', async () => {
    unreadable.add(second);
    await indexer.rebuild();
    expect(indexer.has('app.string.other')).toBe(false);
    unreadable.delete(second);
    clearIO();
    await fire(first);
    expect(vscode.workspace.fs.readFile).toHaveBeenCalledTimes(2);
    expect(indexer.get('app.string.other')?.value).toBe('second');
    contents.set(second, '{');
    await fire(second);
    expect(indexer.has('app.string.other')).toBe(false);
    contents.set(second, document('repaired', 'other'));
    await fire(second);
    expect(indexer.get('app.string.other')?.value).toBe('repaired');
  });

  it('drops stale parsed candidates as soon as another edit arrives, before debounce expires', async () => {
    await indexer.rebuild();
    const pending = deferred<ResourceDocumentResult[]>();
    let input: readonly ResourceDocument[] = [];
    vi.spyOn(getAnalysisEngine(), 'parseResources').mockImplementationOnce((documents) => {
      input = documents;
      return pending.promise;
    });
    const updated = vi.fn();
    indexer.onDidUpdate(updated);
    contents.set(first, document('stale'));
    await fire(first);
    contents.set(first, document('newest'));
    watchers()[0].fireChange(vscode.Uri.file(first));
    pending.resolve(input.map(parseResourceDocument));
    await vi.advanceTimersByTimeAsync(0);
    expect(updated).not.toHaveBeenCalled();
    expect(indexer.get('app.string.title')?.value).toBe('first');
    await vi.advanceTimersByTimeAsync(200);
    expect(updated).toHaveBeenCalledTimes(1);
    expect(indexer.get('app.string.title')?.value).toBe('newest');
  });

  it('does not resurrect a file deleted while its changed content is being parsed', async () => {
    await indexer.rebuild();
    const pending = deferred<ResourceDocumentResult[]>();
    let input: readonly ResourceDocument[] = [];
    vi.spyOn(getAnalysisEngine(), 'parseResources').mockImplementationOnce((documents) => {
      input = documents;
      return pending.promise;
    });
    await fire(first);
    contents.delete(first);
    watchers()[0].fireDelete(vscode.Uri.file(first));
    pending.resolve(input.map(parseResourceDocument));
    await vi.advanceTimersByTimeAsync(200);
    expect(indexer.has('app.string.title')).toBe(false);
    expect(indexer.has('app.string.other')).toBe(true);
  });

  it.each(['fireChange', 'fireCreate', 'fireDelete'] as const)('waits for a valid initial snapshot after %s interrupts discovery', async (event) => {
    const pending = deferred<Uint8Array>();
    const started = deferred<void>();
    vi.mocked(vscode.workspace.fs.readFile).mockImplementationOnce(() => {
      started.resolve();
      return pending.promise;
    });
    const parsing = deferred<void>();
    const parsed = deferred<ResourceDocumentResult[]>();
    let input: readonly ResourceDocument[] = [];
    vi.spyOn(getAnalysisEngine(), 'parseResources').mockImplementationOnce((documents) => {
      input = documents;
      parsing.resolve();
      return parsed.promise;
    });
    const updated = vi.fn();
    indexer.onDidUpdate(updated);
    let settled = false;
    const initial = indexer.ensureInitialized().then(() => { settled = true; });
    await started.promise;
    const created = `${root}/newmodule/src/main/resources/base/element/string.json`;
    if (event === 'fireCreate') contents.set(created, document('created', 'created'));
    else if (event === 'fireDelete') contents.delete(first);
    else contents.set(first, document('edited'));
    watchers()[0][event](vscode.Uri.file(event === 'fireCreate' ? created : first));
    pending.resolve(Buffer.from(document('stale first')));
    await parsing.promise;
    expect(settled).toBe(false);
    expect(updated).not.toHaveBeenCalled();
    parsed.resolve(input.map(parseResourceDocument));
    await initial;
    expect(settled).toBe(true);
    expect(updated).toHaveBeenCalledTimes(1);
    expect(indexer.get('app.string.other')?.value).toBe('second');
    if (event === 'fireCreate') expect(indexer.get('app.string.created')?.value).toBe('created');
    else if (event === 'fireDelete') expect(indexer.has('app.string.title')).toBe(false);
    else expect(indexer.get('app.string.title')?.value).toBe('edited');
  });

  it.each(['fireChange', 'fireDelete'] as const)('keeps an explicit refresh pending through %s with an existing index', async (event) => {
    await indexer.rebuild();
    const reading = deferred<void>();
    const read = deferred<Uint8Array>();
    vi.mocked(vscode.workspace.fs.readFile).mockImplementationOnce(() => {
      reading.resolve();
      return read.promise;
    });
    const parsing = deferred<void>();
    const parsed = deferred<ResourceDocumentResult[]>();
    let input: readonly ResourceDocument[] = [];
    vi.spyOn(getAnalysisEngine(), 'parseResources').mockImplementationOnce((documents) => {
      input = documents;
      parsing.resolve();
      return parsed.promise;
    });
    const updated = vi.fn();
    indexer.onDidUpdate(updated);
    let settled = false;
    const refresh = indexer.rebuild().then(() => { settled = true; });
    await reading.promise;
    if (event === 'fireDelete') contents.delete(first);
    else contents.set(first, document('edited'));
    watchers()[0][event](vscode.Uri.file(first));
    read.resolve(Buffer.from(document('stale candidate')));
    await parsing.promise;
    expect(settled).toBe(false);
    expect(updated).not.toHaveBeenCalled();
    expect(indexer.get('app.string.title')?.value).toBe('first');
    parsed.resolve(input.map(parseResourceDocument));
    await refresh;
    expect(updated).toHaveBeenCalledTimes(1);
    if (event === 'fireDelete') expect(indexer.has('app.string.title')).toBe(false);
    else expect(indexer.get('app.string.title')?.value).toBe('edited');
  });

  it('preserves workspace order and removes files belonging to a removed root', async () => {
    const otherRoot = '/workspace/other';
    const other = `${otherRoot}/entry/src/main/resources/base/element/string.json`;
    contents.set(other, document('other workspace'));
    vscode.workspace.workspaceFolders!.push({ uri: vscode.Uri.file(otherRoot), name: 'other', index: 1 });
    await indexer.rebuild();
    expect(indexer.get('app.string.title')?.value).toBe('other workspace');
    contents.set(first, document('edited first workspace'));
    await fire(first);
    expect(indexer.get('app.string.title')?.value).toBe('other workspace');
    vscode.workspace.workspaceFolders!.pop();
    onFoldersChanged();
    await vi.advanceTimersByTimeAsync(200);
    expect(indexer.get('app.string.title')?.value).toBe('edited first workspace');
    expect(indexer.get('app.string.title')?.fileUri.fsPath).toBe(first);
  });

  it('uses the currently enabled engine for changed files after native is disabled', async () => {
    await indexer.rebuild();
    nativeEnabled = false;
    contents.set(first, document('typescript edit'));
    clearIO();
    await fire(first);
    expect(getAnalysisEngine().lastOperationBackend).toBe('typescript');
    expect(indexer.get('app.string.title')?.value).toBe('typescript edit');
    expect(indexer.get('app.string.other')?.value).toBe('second');
    expect(vscode.workspace.fs.readFile).toHaveBeenCalledTimes(1);
  });

  it('does not publish or retain incremental results after disposal', async () => {
    await indexer.rebuild();
    const pending = deferred<ResourceDocumentResult[]>();
    let input: readonly ResourceDocument[] = [];
    vi.spyOn(getAnalysisEngine(), 'parseResources').mockImplementationOnce((documents) => {
      input = documents;
      return pending.promise;
    });
    const updated = vi.fn();
    indexer.onDidUpdate(updated);
    await fire(first);
    indexer.dispose();
    pending.resolve(input.map(parseResourceDocument));
    await vi.advanceTimersByTimeAsync(0);
    clearIO();
    await indexer.rebuild();
    expect(indexer.size).toBe(0);
    expect(updated).not.toHaveBeenCalled();
    expect(vscode.workspace.fs.readFile).not.toHaveBeenCalled();
  });
});

describe('project indexing input reduction', () => {
  beforeEach(() => {
    (vscode as any).__reset();
    initializeAnalysisEngine({ extensionPath: '/unused', canUseNative: () => false });
  });

  afterEach(() => {
    disposeAnalysisEngine();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('deduplicates normalized paths before analysis while preserving first-seen order', async () => {
    const one = `${root}/entry/src/main/ets/pages/One.ets`;
    const two = `${root}/entry/src/main/ets/pages/Two.ets`;
    vscode.workspace.findFiles = vi.fn(async () => [vscode.Uri.file(two), vscode.Uri.file(one), vscode.Uri.file(two.replace(/\//g, '\\'))]) as any;
    const classify = vi.spyOn(getAnalysisEngine(), 'classifyFiles');
    const tracker = new HarmonyProjectFileTracker(vscode.Uri.file(root));
    try {
      const index = await tracker.rebuild();
      expect(classify).toHaveBeenCalledWith(root, [two, one]);
      expect(index.files.map((file) => file.path)).toEqual([one, two]);
    } finally {
      tracker.dispose();
    }
  });

  it.each([
    { existingIndex: false, event: 'fireChange' },
    { existingIndex: false, event: 'fireDelete' },
    { existingIndex: true, event: 'fireDelete' },
  ] as const)('waits for a committed project snapshot after $event (existing index: $existingIndex)', async ({ existingIndex, event }) => {
    vi.useFakeTimers();
    const source = `${root}/entry/src/main/ets/pages/One.ets`;
    vscode.workspace.findFiles = vi.fn(async () => [vscode.Uri.file(source)]) as any;
    const bus = new HarmonyEventBus();
    const updated = vi.fn();
    bus.on('project:indexUpdated', updated);
    const tracker = new HarmonyProjectFileTracker(vscode.Uri.file(root), bus);
    try {
      if (existingIndex) await tracker.rebuild();
      updated.mockClear();
      const pending = deferred<TrackedFile[]>();
      const started = deferred<void>();
      const newest = deferred<TrackedFile[]>();
      const newStarted = deferred<void>();
      vi.spyOn(getAnalysisEngine(), 'classifyFiles')
        .mockImplementationOnce(() => {
          started.resolve();
          return pending.promise;
        })
        .mockImplementationOnce(() => {
          newStarted.resolve();
          return newest.promise;
        });
      let settled = false;
      const scan = tracker.rebuild().then((index) => { settled = true; return index; });
      await started.promise;
      if (event === 'fireDelete') vi.mocked(vscode.workspace.findFiles).mockResolvedValue([]);
      watchers()[0][event](vscode.Uri.file(source));
      pending.resolve([classifyHarmonyFile(root, source)!]);
      await newStarted.promise;
      expect(settled).toBe(false);
      expect(updated).not.toHaveBeenCalled();
      expect(tracker.getIndex()?.files.length).toBe(existingIndex ? 1 : undefined);
      const expected = event === 'fireDelete' ? [] : [classifyHarmonyFile(root, source)!];
      newest.resolve(expected);
      expect((await scan).files).toEqual(expected);
      expect(updated).toHaveBeenCalledTimes(1);
    } finally {
      tracker.dispose();
      bus.dispose();
    }
  });
});
