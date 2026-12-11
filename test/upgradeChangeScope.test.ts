import { describe, it, expect } from 'vitest';
import { affectsScan } from '../src/upgrade/changeScope';
describe('scan invalidation boundaries', () => {
  it('ignores unrelated edits in file mode but invalidates on SDK changes', () => {
    expect(affectsScan('/app/other.ets', '/app', '/app/page.ets', 'file')).toBe(false);
    expect(affectsScan('/app/page.ets', '/app', '/app/page.ets', 'file')).toBe(true);
    expect(affectsScan('/app/build-profile.json5', '/app', '/app/page.ets', 'file')).toBe(true);
  });
  it('does not confuse sibling roots or generated files with workspace inputs', () => {
    for (const file of ['/application/page.ets', '/app/dist/page.ets', '/app/oh_modules/pkg/page.ets', '/app/readme.md']) {
      expect(affectsScan(file, '/app', undefined, 'workspace')).toBe(false);
    }
    expect(affectsScan('/app/entry/page.ets', '/app', undefined, 'workspace')).toBe(true);
  });
  it('handles Windows paths without using a substring workspace match', () => {
    expect(affectsScan('C:\\app\\page.ets', 'C:\\app', 'C:\\app\\page.ets', 'file')).toBe(true);
    expect(affectsScan('C:\\apps\\page.ets', 'C:\\app', undefined, 'workspace')).toBe(false);
  });
});
