import { describe, expect, it } from 'vitest';
import { isSafeExternalUrl, isSafeOhpmPackageName } from '../src/utils/security';

describe('security helpers', () => {
  it('accepts known-safe OHPM package names', () => {
    expect(isSafeOhpmPackageName('@ohos/axios')).toBe(true);
    expect(isSafeOhpmPackageName('dayjs')).toBe(true);
  });

  it('rejects unsafe OHPM package names', () => {
    expect(isSafeOhpmPackageName('axios && whoami')).toBe(false);
    expect(isSafeOhpmPackageName('../axios')).toBe(false);
  });

  it('allows expected external URL schemes and blocks script URLs', () => {
    expect(isSafeExternalUrl('https://example.com')).toBe(true);
    expect(isSafeExternalUrl('http://127.0.0.1:9222')).toBe(true);
    expect(isSafeExternalUrl('chrome://inspect/#devices')).toBe(true);
    expect(isSafeExternalUrl('edge://inspect/#devices')).toBe(true);
    expect(isSafeExternalUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeExternalUrl('data:text/html,boom')).toBe(false);
  });
});
