import { describe, it, expect, vi } from 'vitest';
import { scanFiles, ScanCancelled, type ScanDependencies } from '../src/upgrade/scanService';

const deps = (): ScanDependencies => ({
  read: vi.fn(async file => file.id),
  analyze: vi.fn(async () => [{ line: 1, offset: 0 }]),
  cancelled: () => false,
  progress: vi.fn(),
});

describe('upgrade scan coordinator', () => {
  it('deduplicates files and caps locations without truncating analysis counts', async () => {
    const input = deps();
    const report = await scanFiles([{id:'a'}, {id:'a'}, {id:'b'}], input, 1);
    expect(report).toMatchObject({ scanned: 2, total: 2, matched: 2, issues: [] });
    expect(report.locations).toHaveLength(1);
    expect(input.analyze).toHaveBeenCalledTimes(2);
  });
  it('reports unreadable and oversized files individually while continuing', async () => {
    const input = deps();
    input.read = async file => {
      if (file.id === 'broken') throw new Error('denied');
      return file.id === 'large' ? null : 'code';
    };
    const report = await scanFiles(['broken','large','ok'].map(id => ({id})), input);
    expect(report.scanned).toBe(1);
    expect(report.issues).toEqual([{id:'broken',reason:'read-failed'}, {id:'large',reason:'too-large'}]);
  });
  it('does not turn a broken worker into a successful empty report', async () => {
    const input = deps();
    input.analyze = async () => { throw new Error('worker failed'); };
    await expect(scanFiles([{id:'a'}], input)).rejects.toThrow('worker failed');
  });
  it('does not dispatch analysis after cancellation during a file read', async () => {
    const input = deps();
    let cancelled = false;
    input.cancelled = () => cancelled;
    input.read = async () => { cancelled = true; return 'code'; };
    await expect(scanFiles([{id:'a'}], input)).rejects.toBeInstanceOf(ScanCancelled);
    expect(input.analyze).not.toHaveBeenCalled();
    expect(input.progress).not.toHaveBeenCalled();
  });
  it('discards results and progress when cancellation races analysis completion', async () => {
    const input = deps();
    let cancelled = false;
    input.cancelled = () => cancelled;
    input.analyze = async () => { cancelled = true; return [{line:1,offset:0}]; };
    await expect(scanFiles([{id:'a'}], input)).rejects.toBeInstanceOf(ScanCancelled);
    expect(input.progress).not.toHaveBeenCalled();
  });
});
