import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { classifyHarmonyFile, HarmonyProjectFileTracker, summarizeTrackedFiles } from '../src/project/fileTracker';
import { ResourceIndexer } from '../src/resource/resourceIndexer';
import { disposeAnalysisEngine, initializeAnalysisEngine } from '../src/analysis/engine';
import { INDEX_EXCLUDE_GLOB } from '../src/utils/indexing';

const load = createRequire(import.meta.url);
const { minimatch } = createRequire(load.resolve('glob'))('minimatch') as {
  minimatch: (name: string, pattern: string, options: { dot: boolean }) => boolean;
};
const root = '/workspace/project,with{braces}';
const oldPatterns = [
  '**/*.ets', '**/oh-package.json5', '**/src/main/module.json5', 'AppScope/app.json5',
  'build-profile.json5', 'hvigor/hvigor-config.json5', 'hvigorw', 'hvigorw.bat', '**/src/main/resources/**',
];

describe('index discovery', () => {
  const owners: vscode.Disposable[] = [];

  beforeEach(() => {
    (vscode as any).__reset();
    initializeAnalysisEngine({ extensionPath: '/unused', canUseNative: () => false });
    vscode.workspace.workspaceFolders = [{ uri: vscode.Uri.file(root), name: 'demo', index: 0 }];
  });

  afterEach(() => {
    owners.splice(0).forEach(owner => owner.dispose());
    disposeAnalysisEngine();
    vi.restoreAllMocks();
  });

  it('searches once with the exact former alternatives, without broadening root-only files', async () => {
    const candidates = [
      'Root.ets', '.hidden/Hidden.ets', 'nested/pages/页面.ets',
      'entry/src/main/ets/pages/Index.ets', 'entry/src/main/resources/rawfile/code.ets',
      'entry/src/main/resources/base/media/.icon.svg', 'entry/src/main/resources/base/element/string.json',
      'oh-package.json5', 'nested/oh-package.json5', 'entry/src/main/module.json5',
      'AppScope/app.json5', 'build-profile.json5', 'hvigor/hvigor-config.json5', 'hvigorw', 'hvigorw.bat',
      'nested/AppScope/app.json5', 'nested/build-profile.json5', 'nested/hvigor/hvigor-config.json5',
      'nested/hvigorw', 'nested/hvigorw.bat', 'entry/src/main/module.json', 'Root.ets.backup',
      'entry/build/generated.ets', 'entry/.hvigor/generated.ets', 'oh_modules/lib/page.ets',
      'node_modules/lib/page.ets', '.git/page.ets', 'build-profile.json',
    ];
    const matches = (name: string, pattern: string) => minimatch(name, pattern, { dot: true });
    const expected = candidates.filter(name => oldPatterns.some(pattern => matches(name, pattern))
      && !matches(name, INDEX_EXCLUDE_GLOB));
    vscode.workspace.findFiles = vi.fn(async (pattern: any, exclude: any) => {
      expect(pattern.base.fsPath).toBe(root);
      expect(exclude).toBe(INDEX_EXCLUDE_GLOB);
      const selected = candidates.filter(name => matches(name, pattern.pattern) && !matches(name, exclude));
      expect(selected).toEqual(expected);
      return selected.reverse().map(name => vscode.Uri.file(`${root}/${name}`));
    }) as any;
    const tracker = new HarmonyProjectFileTracker(vscode.Uri.file(root));
    owners.push(tracker);
    const index = await tracker.rebuild();
    expect(vscode.workspace.findFiles).toHaveBeenCalledTimes(1);
    const previousFiles = expected.map(name => classifyHarmonyFile(root, `${root}/${name}`))
      .filter(file => file !== undefined);
    expect(index).toEqual(summarizeTrackedFiles(root, previousFiles));
    expect(index.files.filter(file => file.path.endsWith('/code.ets'))).toHaveLength(1);
  });

  it('retains the committed project index after search failure and allows a later retry', async () => {
    const first = vscode.Uri.file(`${root}/entry/src/main/ets/First.ets`);
    const second = vscode.Uri.file(`${root}/entry/src/main/ets/Second.ets`);
    vscode.workspace.findFiles = vi.fn().mockResolvedValueOnce([first])
      .mockRejectedValueOnce(new Error('search failed')).mockResolvedValueOnce([second]) as any;
    const tracker = new HarmonyProjectFileTracker(vscode.Uri.file(root));
    owners.push(tracker);
    const previous = await tracker.rebuild();
    await expect(tracker.rebuild()).rejects.toThrow('search failed');
    expect(tracker.getIndex()).toBe(previous);
    expect((await tracker.rebuild()).files.map(file => file.path)).toEqual([second.fsPath]);
    expect(vscode.workspace.findFiles).toHaveBeenCalledTimes(3);
  });

  it('retains resource provider order and category precedence', async () => {
    const earlier = vscode.Uri.file(`${root}/z/src/main/resources/base/element/media.json`);
    const later = vscode.Uri.file(`${root}/a/src/main/resources/base/element/media.json`);
    const media = vscode.Uri.file(`${root}/z/src/main/resources/base/media/logo.png`);
    const profile = vscode.Uri.file(`${root}/z/src/main/resources/base/profile/routes.json`);
    vscode.workspace.findFiles = vi.fn().mockResolvedValueOnce([earlier, later])
      .mockResolvedValueOnce([media]).mockResolvedValueOnce([profile]) as any;
    vscode.workspace.fs.readFile = vi.fn(async (uri: vscode.Uri) => Buffer.from(JSON.stringify({ media: [
      { name: 'logo', value: 'shadowed by media' }, { name: 'winner', value: uri === later ? 'later' : 'earlier' },
    ] }))) as any;
    const indexer = new ResourceIndexer();
    owners.push(indexer);
    await indexer.rebuild();
    expect(indexer.get('app.media.logo')?.fileUri.fsPath).toBe(media.fsPath);
    expect(indexer.get('app.media.logo')?.value).toBeUndefined();
    expect(indexer.get('app.media.winner')?.value).toBe('later');
    expect(indexer.get('app.profile.routes')?.fileUri.fsPath).toBe(profile.fsPath);
    expect(indexer.getAll().map(entry => entry.key)).toEqual(['app.media.logo', 'app.media.winner', 'app.profile.routes']);
    expect(vi.mocked(vscode.workspace.findFiles).mock.calls.map(([pattern]) => (pattern as any).pattern))
      .toEqual(['**/resources/base/element/*.json', '**/resources/base/media/*', '**/resources/base/profile/*.json']);
  });
});
