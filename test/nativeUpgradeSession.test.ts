import { describe, expect, it, vi } from 'vitest';
import { NativeUpgradeAnalysisSession, type UpgradeAnalyzer } from '../src/upgrade/nativeAnalysisSession';
import { NativeInputError, type NativeBackend } from '../src/analysis/nativeClient';

const match = [{ line: 1, offset: 7 }];
function setup(allowed = () => true) {
  const native: NativeBackend = {
    classifyFiles: vi.fn(), parseResources: vi.fn(), dispose: vi.fn(),
    analyzeRouterImports: vi.fn(async () => [{ id: 'source', occurrences: match }]),
  };
  const fallback: UpgradeAnalyzer = { cancelled: false, analyze: vi.fn(async () => match), dispose: vi.fn() };
  const createFallback = vi.fn(() => fallback);
  const createNativeClient = vi.fn(() => native);
  const session = new NativeUpgradeAnalysisSession('/worker.js', {
    extensionPath: '/extension', canUseNative: allowed, createNativeClient, createFallback,
  });
  return { session, native, fallback, createNativeClient, createFallback };
}

describe('manual native upgrade analysis', () => {
  it('does not start either process until requested and uses TS when native is disallowed', async () => {
    const s = setup(() => false);
    expect(s.createNativeClient).not.toHaveBeenCalled();
    expect(s.createFallback).not.toHaveBeenCalled();
    expect(await s.session.analyze('text')).toEqual(match);
    expect(s.createNativeClient).not.toHaveBeenCalled();
    expect(s.session.lastOperationBackend).toBe('typescript');
    s.session.dispose();
    expect(s.fallback.dispose).toHaveBeenCalledOnce();
  });

  it('uses native results without constructing the TS worker', async () => {
    const s = setup();
    expect(await s.session.analyze("import '@ohos.router';")).toEqual(match);
    expect(s.createFallback).not.toHaveBeenCalled();
    expect(s.session.lastOperationBackend).toBe('rust');
    s.session.dispose();
    expect(s.native.dispose).toHaveBeenCalledOnce();
  });

  it('falls back for unsupported documents and resumes native on the next document', async () => {
    const s = setup();
    vi.mocked(s.native.analyzeRouterImports!).mockResolvedValueOnce([{ id: 'source', occurrences: [], fallback: true }]);
    await s.session.analyze('unsupported');
    expect(s.session.lastOperationBackend).toBe('typescript');
    await s.session.analyze('supported');
    expect(s.session.lastOperationBackend).toBe('rust');
    expect(s.createNativeClient).toHaveBeenCalledOnce();
    expect(s.fallback.analyze).toHaveBeenCalledExactlyOnceWith('unsupported');
    s.session.dispose();
  });

  it.each([true, false])('handles a native error without changing analysis results (bounded=%s)', async bounded => {
    const s = setup();
    vi.mocked(s.native.analyzeRouterImports!).mockRejectedValueOnce(bounded ? new NativeInputError('limit') : new Error('exit'));
    expect(await s.session.analyze('first')).toEqual(match);
    expect(await s.session.analyze('next')).toEqual(match);
    expect(s.native.analyzeRouterImports).toHaveBeenCalledTimes(bounded ? 2 : 1);
    expect(s.createNativeClient).toHaveBeenCalledOnce();
    s.session.dispose();
  });

  it('discards an in-flight native result when configuration or trust revokes access', async () => {
    let allowed = true;
    const s = setup(() => allowed);
    let finish!: (value: any) => void;
    vi.mocked(s.native.analyzeRouterImports!).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const result = s.session.analyze('text');
    allowed = false;
    finish([{ id: 'source', occurrences: [] }]);
    expect(await result).toEqual(match);
    expect(s.session.lastOperationBackend).toBe('typescript');
    expect(s.native.dispose).toHaveBeenCalledOnce();
    s.session.dispose();
  });

  it('settles cancellation without starting fallback work or accepting later requests', async () => {
    const s = setup();
    let reject!: (error: Error) => void;
    vi.mocked(s.native.analyzeRouterImports!).mockReturnValueOnce(new Promise((_resolve, fail) => { reject = fail; }));
    vi.mocked(s.native.dispose).mockImplementation(() => reject(new Error('disposed')));
    const result = s.session.analyze('text');
    await expect(s.session.analyze('overlap')).rejects.toThrow('unavailable');
    s.session.dispose();
    await expect(result).rejects.toThrow('cancelled');
    await expect(s.session.analyze('later')).rejects.toThrow('cancelled');
    expect(s.createFallback).not.toHaveBeenCalled();
  });

  it('does not turn worker failure into successful empty results', async () => {
    const s = setup(() => false);
    vi.mocked(s.fallback.analyze).mockRejectedValueOnce(new Error('Analysis timed out.'));
    await expect(s.session.analyze('text')).rejects.toThrow('timed out');
    s.session.dispose();
  });
});
