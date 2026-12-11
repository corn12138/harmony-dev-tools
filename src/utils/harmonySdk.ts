import JSON5 from 'json5';

export interface HarmonyRelease {
  apiLevel: number;
  sdkVersion: string;
  label: string;
}

export interface DetectedHarmonySdk {
  field: 'targetSdkVersion' | 'compileSdkVersion' | 'compatibleSdkVersion';
  rawValue: string;
  apiLevel: number | null;
}

const SDK_FIELD_PRIORITY = [
  'targetSdkVersion',
  'compileSdkVersion',
  'compatibleSdkVersion',
] as const;

export const HARMONY_RELEASES: HarmonyRelease[] = [
  { apiLevel: 12, sdkVersion: '5.0.0(12)', label: 'HarmonyOS 5.0.0' },
  { apiLevel: 13, sdkVersion: '5.0.1(13)', label: 'HarmonyOS 5.0.1' },
  { apiLevel: 14, sdkVersion: '5.0.2(14)', label: 'HarmonyOS 5.0.2' },
  { apiLevel: 17, sdkVersion: '5.0.5(17)', label: 'HarmonyOS 5.0.5' },
  { apiLevel: 20, sdkVersion: '6.0.0(20)', label: 'HarmonyOS 6.0.0' },
  { apiLevel: 22, sdkVersion: '6.0.2(22)', label: 'HarmonyOS 6.0.2' },
  { apiLevel: 23, sdkVersion: '6.1.0(23)', label: 'HarmonyOS 6.1.0' },
  { apiLevel: 24, sdkVersion: '6.1.1(24)', label: 'HarmonyOS 6.1.1' },
  { apiLevel: 26, sdkVersion: '26.0.0', label: 'HarmonyOS API 26.0.0' },
] as const;

export const LATEST_HARMONY_RELEASE = HARMONY_RELEASES[HARMONY_RELEASES.length - 1];
export const DEFAULT_TEMPLATE_TARGET_SDK = '6.0.0(20)';
export const DEFAULT_TEMPLATE_COMPATIBLE_SDK = '6.0.0(20)';
export const DEFAULT_OH_PACKAGE_MODEL_VERSION = '5.0.5';

export interface HarmonyApiVersion {
  major: number;
  minor: number;
  patch: number;
  format: 'legacy' | 'semver';
}

/** Preserve minor/patch versions: the API numbering contract changes at 26.0.0.
 * https://developer.huawei.com/consumer/cn/doc/doccenter-release-notes/version-number-26
 */
export function parseHarmonyApiVersion(rawValue: string | number): HarmonyApiVersion | null {
  const value = String(rawValue).trim();
  const legacy = /^(?:[1-9]\d*\.\d+\.\d+\(([1-9]\d*)\)|([1-9]\d*))$/.exec(value);
  if (legacy) {
    const major = Number(legacy[1] ?? legacy[2]);
    return Number.isSafeInteger(major) ? { major, minor: 0, patch: 0, format: 'legacy' } : null;
  }
  const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(value);
  if (!semver) return null;
  const [major, minor, patch] = semver.slice(1).map(Number);
  if (major < 26 || ![major, minor, patch].every(Number.isSafeInteger)) return null;
  return { major, minor, patch, format: 'semver' };
}

export function compareHarmonyApiVersions(left: HarmonyApiVersion, right: HarmonyApiVersion): number {
  return left.major - right.major || left.minor - right.minor || left.patch - right.patch;
}

// Existing metadata describes integer minimum API levels; new rules must use full versions.
export function parseHarmonyApiLevel(rawValue: string | number): number | null {
  return parseHarmonyApiVersion(rawValue)?.major ?? null;
}

export interface ProjectSdkSelection {
  productName?: string;
  versions: Partial<Record<DetectedHarmonySdk['field'], DetectedHarmonySdk & { version: HarmonyApiVersion | null }>>;
  errors: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** A product must be selected explicitly when multiple products exist; guessing can
 * silently validate one product against another product's SDK requirements.
 */
export function parseProjectSdk(text: string, productName?: string): ProjectSdkSelection {
  const result: ProjectSdkSelection = { versions: {}, errors: [] };
  let root: unknown;
  try {
    root = JSON5.parse(text);
  } catch {
    result.errors.push('build-profile.json5 is not valid JSON5.');
    return result;
  }
  if (!isRecord(root)) {
    result.errors.push('build-profile.json5 must contain an object.');
    return result;
  }
  const app = root.app;
  if (app !== undefined && !isRecord(app)) {
    result.errors.push('app must be an object.');
    return result;
  }
  let source = isRecord(app) ? app : root;
  if (source.products !== undefined) {
    const products = source.products;
    if (!Array.isArray(products) || products.length === 0 || !products.every(isRecord)) {
      result.errors.push('app.products must be a non-empty array of objects.');
      return result;
    }
    const matches = productName === undefined ? products : products.filter(p => p.name === productName);
    if (matches.length !== 1) {
      result.errors.push(productName === undefined
        ? 'Select a product before checking SDK compatibility.'
        : `Product "${productName}" was not found or is duplicated.`);
      return result;
    }
    source = matches[0];
    if (typeof source.name === 'string') result.productName = source.name;
  } else if (productName !== undefined) {
    result.errors.push(`Product "${productName}" was not found.`);
    return result;
  }
  for (const field of SDK_FIELD_PRIORITY) {
    const value = source[field];
    if (value === undefined) continue;
    if (typeof value !== 'string' && typeof value !== 'number') {
      result.errors.push(`${field} must be a string or number.`);
      continue;
    }
    const version = parseHarmonyApiVersion(value);
    result.versions[field] = { field, rawValue: String(value), apiLevel: version?.major ?? null, version };
    if (!version) result.errors.push(`Unrecognized ${field}: ${String(value)}.`);
  }
  if (Object.keys(result.versions).length === 0 && result.errors.length === 0) {
    result.errors.push('No SDK versions are configured for the selected project or product.');
  }
  return result;
}

/** Compatibility facade for integer-metadata consumers. Use parseProjectSdk when
 * compile, target and minimum runtime requirements must remain independent.
 */
export function detectHarmonySdkFromBuildProfile(text: string, productName?: string): DetectedHarmonySdk | null {
  const selection = parseProjectSdk(text, productName);
  if (selection.errors.length) return null;
  for (const field of SDK_FIELD_PRIORITY) {
    const sdk = selection.versions[field];
    if (sdk) return { field, rawValue: sdk.rawValue, apiLevel: sdk.apiLevel };
  }
  return null;
}

export function getHarmonyReleaseByApi(apiLevel: number): HarmonyRelease | undefined {
  return HARMONY_RELEASES.find((release) => release.apiLevel === apiLevel);
}
