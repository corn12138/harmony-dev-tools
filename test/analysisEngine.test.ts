import { describe, expect, it, vi } from 'vitest';
import { HybridAnalysisEngine } from '../src/analysis/engine';
import { NativeInputError, type NativeBackend } from '../src/analysis/nativeClient';
import { TypeScriptAnalysisEngine, classifyHarmonyFile, parseResourceDocument } from '../src/analysis/typescriptEngine';
import { AnalysisDisposedError, type TrackedFile } from '../src/analysis/types';

const source = '/project/entry/src/main/ets/pages/Index.ets';
const doc = { id: 'strings', type: 'string', content: '{"string":[{"name":"hello","value":"你好"}]}' };

function nativeBackend(): NativeBackend {
  return {
    classifyFiles: vi.fn(async () => [{ path: source, kind: 'arkts' as const, module: 'entry' }]),
    parseResources: vi.fn(async () => [parseResourceDocument(doc)]),
    dispose: vi.fn(),
  };
}

function engine(native: NativeBackend, canUseNative = () => true) {
  const createNativeClient = vi.fn(() => native);
  const log = vi.fn();
  return {
    analysis: new HybridAnalysisEngine({ extensionPath: '/extension', nativeAvailable: () => true, canUseNative, createNativeClient, log }),
    createNativeClient, log,
  };
}

describe('TypeScript analysis reference', () => {
  it('preserves resource values, missing names and partial entries before an invalid entry', () => {
    const result = parseResourceDocument({ id: 'odd', type: 'string', content: '{"string":[{"name":"ok","value":{"n":1}}, {}, null, {"name":"after"}]}' });
    expect(result.entries).toEqual([
      { key: 'app.string.ok', type: 'string', name: 'ok', value: { n: 1 } },
      { key: 'app.string.undefined', type: 'string', name: undefined, value: undefined },
    ]);
    expect(parseResourceDocument({ ...doc, content: '{broken' }).entries).toEqual([]);
    expect(parseResourceDocument({ ...doc, content: '{"string": "ab"}' }).entries).toHaveLength(2);
  });

  it('keeps legacy path normalization, classification and generated-directory exclusion', () => {
    expect(classifyHarmonyFile('C:\\app\\', 'C:\\app\\entry\\src\\main\\ets\\Index.ets')).toEqual({
      path: 'C:/app/entry/src/main/ets/Index.ets', kind: 'arkts', module: 'entry',
    });
    expect(classifyHarmonyFile('/build/project', '/build/project/entry/src/main/module.json5')).toMatchObject({ kind: 'moduleJson' });
    expect(classifyHarmonyFile('/project', '/project/entry/build/src/main/ets/Index.ets')).toBeUndefined();
    expect(classifyHarmonyFile('/project', '/project-other/entry/src/main/ets/Index.ets')).toBeUndefined();
  });

  it('refuses new work after disposal', async () => {
    const analysis = new TypeScriptAnalysisEngine();
    analysis.dispose();
    await expect(analysis.classifyFiles('/project', [])).rejects.toBeInstanceOf(AnalysisDisposedError);
    await expect(analysis.parseResources([])).rejects.toBeInstanceOf(AnalysisDisposedError);
  });
});

describe('hybrid analysis lifecycle', () => {
  it('keeps empty requests and restricted workspaces on the TS path without creating a process', async () => {
    const native = nativeBackend();
    let allowed = false;
    const { analysis, createNativeClient } = engine(native, () => allowed);
    expect(await analysis.classifyFiles('/project', [source])).toMatchObject([{ kind: 'arkts' }]);
    expect(await analysis.parseResources([doc])).toEqual([parseResourceDocument(doc)]);
    allowed = true;
    expect(await analysis.classifyFiles('/project', [])).toEqual([]);
    expect(await analysis.parseResources([])).toEqual([]);
    expect(createNativeClient).not.toHaveBeenCalled();
    expect(analysis.backend).toBe('typescript');
    analysis.dispose();
  });

  it('does not attempt native startup when the bundled binary is absent', async () => {
    const createNativeClient = vi.fn(() => nativeBackend());
    const analysis = new HybridAnalysisEngine({ extensionPath: '/missing/extension', canUseNative: () => true, createNativeClient });
    expect(await analysis.parseResources([doc])).toEqual([parseResourceDocument(doc)]);
    expect(createNativeClient).not.toHaveBeenCalled();
    expect(analysis.backend).toBe('typescript');
    analysis.dispose();
  });

  it('batches requests and reprocesses only unsupported documents with legacy semantics', async () => {
    const odd = { id: 'odd', type: 'string', content: '{"string":[{"name":"ok"},null]}' };
    const native = nativeBackend();
    vi.mocked(native.parseResources).mockResolvedValue([parseResourceDocument(doc), { id: 'odd', entries: [], fallback: true }]);
    const { analysis } = engine(native);
    expect(await analysis.parseResources([doc, odd])).toEqual([parseResourceDocument(doc), parseResourceDocument(odd)]);
    expect(native.parseResources).toHaveBeenCalledExactlyOnceWith([doc, odd]);
    expect(analysis.backend).toBe('rust');
    expect(analysis.lastOperationBackend).toBe('mixed');
    analysis.dispose();
  });

  it('handles input limits per request without disabling the native core', async () => {
    const native = nativeBackend();
    vi.mocked(native.classifyFiles).mockRejectedValueOnce(new NativeInputError('too large'));
    const { analysis, createNativeClient, log } = engine(native);
    expect(await analysis.classifyFiles('/project', [source])).toMatchObject([{ kind: 'arkts' }]);
    expect(analysis.lastOperationBackend).toBe('typescript');
    await analysis.classifyFiles('/project', [source]);
    expect(analysis.lastOperationBackend).toBe('rust');
    expect(createNativeClient).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledOnce();
    analysis.dispose();
  });

  it('falls back once after a process fault and does not retry native startup', async () => {
    const native = nativeBackend();
    vi.mocked(native.classifyFiles).mockRejectedValue(new Error('crashed'));
    const { analysis, createNativeClient, log } = engine(native);
    expect(await analysis.classifyFiles('/project', [source])).toMatchObject([{ kind: 'arkts' }]);
    await analysis.classifyFiles('/project', [source]);
    expect(analysis.backend).toBe('fallback');
    expect(native.classifyFiles).toHaveBeenCalledOnce();
    expect(native.dispose).toHaveBeenCalledOnce();
    expect(createNativeClient).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledOnce();
    analysis.dispose();
  });

  it('does not run the TS fallback after disposal while a request is in flight', async () => {
    const native = nativeBackend();
    let reject!: (error: Error) => void;
    vi.mocked(native.parseResources).mockReturnValue(new Promise((_resolve, fail) => { reject = fail; }));
    const { analysis } = engine(native);
    const pending = analysis.parseResources([doc]);
    analysis.dispose();
    reject(new Error('child stopped'));
    await expect(pending).rejects.toBeInstanceOf(AnalysisDisposedError);
    expect(analysis.lastOperationBackend).toBeUndefined();
    expect(analysis.backend).toBe('disposed');
  });

  it('does not restore a failed native backend when another request resolves late', async () => {
    const native = nativeBackend();
    let finish!: (files: TrackedFile[]) => void;
    vi.mocked(native.classifyFiles).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
      .mockRejectedValueOnce(new Error('protocol fault'));
    const { analysis } = engine(native);
    const pending = analysis.classifyFiles('/project', [source]);
    await analysis.classifyFiles('/project', [source]);
    finish([]);
    expect(await pending).toMatchObject([{ kind: 'arkts' }]);
    expect(analysis.backend).toBe('fallback');
    analysis.dispose();
  });

  it('can return to native after a deliberate mode change, without reporting a crash', async () => {
    const native = nativeBackend();
    let allowed = true;
    const { analysis, createNativeClient } = engine(native, () => allowed);
    await analysis.classifyFiles('/project', [source]);
    allowed = false;
    await analysis.classifyFiles('/project', [source]);
    expect(analysis.backend).toBe('typescript');
    expect(native.dispose).toHaveBeenCalledOnce();
    allowed = true;
    await analysis.classifyFiles('/project', [source]);
    expect(analysis.backend).toBe('rust');
    expect(createNativeClient).toHaveBeenCalledTimes(2);
    analysis.dispose();
  });

  it('discards an in-flight native response when native execution is disabled', async () => {
    const native = nativeBackend();
    let finish!: (files: TrackedFile[]) => void;
    vi.mocked(native.classifyFiles).mockReturnValue(new Promise(resolve => { finish = resolve; }));
    let allowed = true;
    const { analysis } = engine(native, () => allowed);
    const pending = analysis.classifyFiles('/project', [source]);
    allowed = false;
    finish([]);
    expect(await pending).toMatchObject([{ kind: 'arkts' }]);
    expect(analysis.backend).toBe('typescript');
    expect(native.dispose).toHaveBeenCalledOnce();
    analysis.dispose();
  });
});
