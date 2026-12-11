import { existsSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { HybridAnalysisEngine, initializeAnalysisEngine, disposeAnalysisEngine } from '../src/analysis/engine';
import { NativeAnalysisClient, resolveBundledNativePath } from '../src/analysis/nativeClient';
import { TypeScriptAnalysisEngine } from '../src/analysis/typescriptEngine';
import type { AnalysisEngine, ResourceDocument } from '../src/analysis/types';

describe.skipIf(process.env.HARMONY_NATIVE_TESTS !== '1')('bundled Rust integration', () => {
  const root = path.resolve(__dirname, '..');
  const owned: Array<{ dispose(): void }> = [];
  const nativeEngine = () => {
    const engine = new HybridAnalysisEngine({ extensionPath: root, canUseNative: () => true });
    owned.push(engine);
    return engine;
  };
  const compareResources = async (engine: AnalysisEngine, documents: ResourceDocument[]) => {
    const ts = new TypeScriptAnalysisEngine();
    owned.push(ts);
    expect(await engine.parseResources(documents)).toStrictEqual(await ts.parseResources(documents));
  };

  beforeAll(() => {
    expect(existsSync(resolveBundledNativePath(root)!)).toBe(true);
  });
  afterEach(() => {
    for (const item of owned.splice(0)) item.dispose();
    disposeAnalysisEngine();
    vi.restoreAllMocks();
  });

  it('classifies all project kinds, exclusions, duplicate and Unicode paths identically', async () => {
    const engine = nativeEngine();
    const ts = new TypeScriptAnalysisEngine();
    owned.push(ts);
    for (const base of ['/workspace/项目', 'C:\\work\\项目', '/']) {
      const paths = [
        'build-profile.json5', 'oh-package.json5', 'AppScope/app.json5', 'hvigor/hvigor-config.json5',
        'hvigorw', 'hvigorw.bat', 'entry/oh-package.json5', 'entry/src/main/module.json5',
        'entry/src/main/ets/pages/页面.ets', 'entry/src/main/resources/base/element/string.json',
        'entry/src/main/resources/base/media/icon.png', 'entry/src/main/ets/pages/页面.ets',
        'node_modules/src/main/ets/No.ets', 'entry/build/src/main/ets/No.ets',
        'entry/src/main/resources/.hvigor/No.json', 'README.md',
      ].map(file => `${base}/${file}`);
      paths.push('/outside/entry/src/main/ets/No.ets', `${base}-other/build-profile.json5`);
      expect(await engine.classifyFiles(base, paths)).toStrictEqual(await ts.classifyFiles(base, paths));
      expect(engine.lastOperationBackend).toBe('rust');
    }
    const rootFiles = ['/build-profile.json5', '/entry/src/main/ets/File.ets'];
    expect(await engine.classifyFiles('/', rootFiles)).toStrictEqual(await ts.classifyFiles('/', rootFiles));
    expect(await engine.classifyFiles('/', rootFiles)).toHaveLength(2);
  });

  it('preserves fixture resources, missing values, nested values, ordering and duplicate names', async () => {
    const engine = nativeEngine();
    const documents = ['string', 'color'].map(type => ({
      id: type, type, content: readFileSync(path.join(root,
        `test/fixtures/e2e-real-app/entry/src/main/resources/base/element/${type}.json`), 'utf8'),
    }));
    documents.push({ id: 'nested', type: 'string', content: JSON.stringify({ string: [
      { name: 'empty' }, { name: 'same', value: '一😀' }, { name: 'same', value: null },
      { name: 'complex', value: { z: [false, 1.25, 'text'], a: { '10': true, '2': false } } },
    ] }) });
    await compareResources(engine, documents);
    expect(engine.lastOperationBackend).toBe('rust');
  });

  it('retains legacy partial results and number/string semantics using per-document fallback', async () => {
    const engine = nativeEngine();
    const sources = [
      '{"string":[{"name":"ok","value":"first"},null,{"name":"lost"}]}',
      '{"string":[{},5,"text",{"name":{"odd":true},"value":true}]}',
      '{"string":"abc"}', '{"string":{}}', 'null', '{broken',
      '{"string":[{"name":"float","value":-0},{"name":"large","value":9007199254740993}]}',
      '{"string":[{"name":"surrogate","value":"\\ud800"}]}',
      '{"string":[{"name":"infinite","value":1e999}]}',
    ];
    await compareResources(engine, sources.map((content, index) => ({ id: `${index}`, type: 'string', content })));
    expect(engine.lastOperationBackend).toBe('mixed');
    await compareResources(engine, [{ id: 'next', type: 'string', content: '{"string":[{"name":"ok","value":"yes"}]}' }]);
    expect(engine.lastOperationBackend).toBe('rust');
  });

  it('correlates concurrent requests and falls back for an oversized request without disabling Rust', async () => {
    const engine = nativeEngine();
    const result = await Promise.all(Array.from({ length: 12 }, (_, index) => engine.classifyFiles('/repo',
      [`/repo/module${index}/src/main/ets/File.ets`])));
    expect(result.map(files => files[0].module)).toEqual(Array.from({ length: 12 }, (_, i) => `module${i}`));
    const many = Array.from({ length: 50_001 }, () => '/repo/build-profile.json5');
    expect(await engine.classifyFiles('/repo', many)).toHaveLength(many.length);
    expect(engine.lastOperationBackend).toBe('typescript');
    await engine.classifyFiles('/repo', ['/repo/build-profile.json5']);
    expect(engine.lastOperationBackend).toBe('rust');
  });

  it('keeps resource index URIs, duplicate precedence and media/profile support with the real core', async () => {
    const vscode = await import('vscode');
    (vscode as any).__reset();
    const workspace = '/repo';
    vscode.workspace.workspaceFolders = [{ name: 'repo', uri: vscode.Uri.file(workspace), index: 0 }];
    const first = vscode.Uri.file('/repo/entry/src/main/resources/base/element/string.json');
    const second = vscode.Uri.file('/repo/feature/src/main/resources/base/element/string.json');
    const media = vscode.Uri.file('/repo/entry/src/main/resources/base/media/icon.png');
    const profile = vscode.Uri.file('/repo/entry/src/main/resources/base/profile/main_pages.json');
    vi.spyOn(vscode.workspace, 'findFiles').mockImplementation(async pattern => {
      const glob = typeof pattern === 'string' ? pattern : (pattern as any).pattern;
      return glob.includes('element') ? [first, second] : glob.includes('media') ? [media] : [profile];
    });
    vi.spyOn(vscode.workspace.fs, 'readFile').mockImplementation(async uri => Buffer.from(JSON.stringify({
      string: [{ name: 'app_name', value: uri.fsPath.includes('/feature/') ? 'last' : 'first' }],
    })));
    const engine = initializeAnalysisEngine({ extensionPath: root, canUseNative: () => true });
    const { ResourceIndexer } = await import('../src/resource/resourceIndexer');
    const indexer = new ResourceIndexer();
    owned.push(indexer);
    await indexer.ensureInitialized();
    expect(engine.lastOperationBackend).toBe('rust');
    expect(indexer.get('app.string.app_name')).toMatchObject({ value: 'last', fileUri: second });
    expect(indexer.get('app.media.icon')).toMatchObject({ fileUri: media });
    expect(indexer.get('app.profile.main_pages')).toMatchObject({ fileUri: profile });
  });

  it('settles pending native work when disposed and rejects later work', async () => {
    const client = new NativeAnalysisClient({ extensionPath: root });
    owned.push(client);
    const pending = client.classifyFiles('/repo', ['/repo/build-profile.json5']);
    client.dispose();
    await expect(pending).rejects.toThrow('disposed');
    await expect(client.parseResources([])).rejects.toThrow('disposed');
  });

  it('keeps project index counts, modules, deduplication and ordering with the real core', async () => {
    const vscode = await import('vscode');
    (vscode as any).__reset();
    const files = [
      '/repo/组件/src/main/ets/页面.ets', '/repo/entry/src/main/ets/Z.ets',
      '/repo/entry/src/main/resources/base/element/string.json', '/repo/build-profile.json5',
    ];
    vi.spyOn(vscode.workspace, 'findFiles').mockResolvedValue(files.map(file => vscode.Uri.file(file)));
    const engine = initializeAnalysisEngine({ extensionPath: root, canUseNative: () => true });
    const { HarmonyProjectFileTracker, summarizeTrackedFiles } = await import('../src/project/fileTracker');
    const tracker = new HarmonyProjectFileTracker(vscode.Uri.file('/repo'));
    owned.push(tracker);
    const actual = await tracker.rebuild();
    const ts = new TypeScriptAnalysisEngine();
    owned.push(ts);
    expect(actual).toStrictEqual(summarizeTrackedFiles('/repo', await ts.classifyFiles('/repo', files)));
    expect(actual.files).toHaveLength(4);
    expect(engine.lastOperationBackend).toBe('rust');
  });
});
