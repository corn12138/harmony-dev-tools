import { describe, it, expect } from 'vitest';
import {
  DEFAULT_OH_PACKAGE_MODEL_VERSION,
  DEFAULT_TEMPLATE_TARGET_SDK,
  detectHarmonySdkFromBuildProfile,
  LATEST_HARMONY_RELEASE,
  parseHarmonyApiLevel,
  parseHarmonyApiVersion,
  parseProjectSdk,
  compareHarmonyApiVersions,
} from '../src/utils/harmonySdk';

describe('harmonySdk', () => {
  describe('parseHarmonyApiLevel', () => {
    it('should parse legacy numeric API values', () => {
      expect(parseHarmonyApiLevel(14)).toBe(14);
      expect(parseHarmonyApiLevel('13')).toBe(13);
    });

    it('should parse modern HarmonyOS sdk strings', () => {
      expect(parseHarmonyApiLevel('6.0.0(20)')).toBe(20);
      expect(parseHarmonyApiLevel('6.0.2(22)')).toBe(22);
    });

    it('should return null for unsupported formats without api suffix', () => {
      expect(parseHarmonyApiLevel('6.0.2')).toBeNull();
    });
  });

  describe('detectHarmonySdkFromBuildProfile', () => {
    it('should prioritize targetSdkVersion over legacy fields', () => {
      const result = detectHarmonySdkFromBuildProfile(`
        {
          app: {
            products: [{
              compatibleSdkVersion: "5.0.5(17)",
              targetSdkVersion: "6.0.0(20)",
              compileSdkVersion: 14
            }]
          }
        }
      `);

      expect(result).toEqual({
        field: 'targetSdkVersion',
        rawValue: '6.0.0(20)',
        apiLevel: 20,
      });
    });

    it('should fall back to compileSdkVersion for legacy projects', () => {
      const result = detectHarmonySdkFromBuildProfile('{ compileSdkVersion: 14 }');
      expect(result).toEqual({
        field: 'compileSdkVersion',
        rawValue: '14',
        apiLevel: 14,
      });
    });

    it('should fall back to compatibleSdkVersion when needed', () => {
      const result = detectHarmonySdkFromBuildProfile('{ compatibleSdkVersion: "5.0.5(17)" }');
      expect(result).toEqual({
        field: 'compatibleSdkVersion',
        rawValue: '5.0.5(17)',
        apiLevel: 17,
      });
    });
  });

  describe('defaults', () => {
    it('should expose modern template defaults', () => {
      expect(DEFAULT_TEMPLATE_TARGET_SDK).toBe('6.0.0(20)');
      expect(DEFAULT_OH_PACKAGE_MODEL_VERSION).toBe('5.0.5');
      expect(LATEST_HARMONY_RELEASE.sdkVersion).toBe('26.0.0');
    });
  });
});


describe('semantic API versions', () => {
  it('recognizes the new API format while retaining patch and minor components', () => {
    expect(parseHarmonyApiVersion('26.1.2')).toEqual({ major: 26, minor: 1, patch: 2, format: 'semver' });
    expect(parseHarmonyApiLevel('26.0.0')).toBe(26);
    expect(compareHarmonyApiVersions(parseHarmonyApiVersion('26.0.1')!, parseHarmonyApiVersion('26.0.0')!)).toBeGreaterThan(0);
    expect(compareHarmonyApiVersions(parseHarmonyApiVersion('26.0.0')!, parseHarmonyApiVersion('6.1.1(24)')!)).toBeGreaterThan(0);
  });

  it.each(['0', '-1', '6.0.2', '26.01.0', '26.0.0beta', 'prefix(22)', '26.0', '9007199254740992'])('rejects malformed or ambiguous version %s', value => {
    expect(parseHarmonyApiVersion(value)).toBeNull();
  });

  it('makes modern project versions available to existing diagnostic consumers', () => {
    expect(detectHarmonySdkFromBuildProfile('{ targetSdkVersion: "26.0.0" }')).toEqual({
      field: 'targetSdkVersion', rawValue: '26.0.0', apiLevel: 26,
    });
  });
});


describe('structured project SDK selection', () => {
  it('ignores comments and nested unrelated fields while preserving each SDK role', () => {
    const result = parseProjectSdk(`{
      // targetSdkVersion: '5.0.0(12)',
      app: { products: [{ name: 'phone',
        compileSdkVersion: '26.0.1', targetSdkVersion: '26.0.0', compatibleSdkVersion: '6.0.0(20)',
        extra: { targetSdkVersion: 13 },
      }] },
    }`);
    expect(result.errors).toEqual([]);
    expect(result.productName).toBe('phone');
    expect(result.versions.compileSdkVersion?.version?.patch).toBe(1);
    expect(result.versions.targetSdkVersion?.rawValue).toBe('26.0.0');
    expect(result.versions.compatibleSdkVersion?.apiLevel).toBe(20);
  });

  it('requires an unambiguous product without borrowing values from other products', () => {
    const text = `{ app: { products: [
      { name: 'phone', targetSdkVersion: '26.0.0' },
      { name: 'tablet', compatibleSdkVersion: 20 },
    ] } }`;
    expect(parseProjectSdk(text).errors).toHaveLength(1);
    expect(detectHarmonySdkFromBuildProfile(text)).toBeNull();
    const selected = parseProjectSdk(text, 'tablet');
    expect(selected.errors).toEqual([]);
    expect(selected.versions.targetSdkVersion).toBeUndefined();
    expect(selected.versions.compatibleSdkVersion?.apiLevel).toBe(20);
    expect(parseProjectSdk(text, 'missing').errors).toHaveLength(1);
  });

  it.each(['{', '[]', '{ app: null }', '{ app: { products: [] } }',
    '{ targetSdkVersion: true }', '{ targetSdkVersion: "nonsense" }',
    '{ unrelated: { targetSdkVersion: 22 } }',
    '{ app: { products: [{name:"x"}, {name:"x"}] } }',
  ])('returns actionable errors rather than extracting a misleading SDK from %s', text => {
    expect(parseProjectSdk(text).errors.length).toBeGreaterThan(0);
    expect(detectHarmonySdkFromBuildProfile(text)).toBeNull();
  });
});
