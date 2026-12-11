export interface WebviewContentSecurityPolicyOptions {
  imageSources?: string[];
  styleSources?: string[];
  scriptSources?: string[];
  fontSources?: string[];
  connectSources?: string[];
}

const HVIGOR_IDENTIFIER_PATTERN = /^[A-Za-z0-9._-]+$/;
const OHPM_PACKAGE_PATTERN = /^(?:@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*$/;
const EXTERNAL_URL_PROTOCOLS = new Set(['http:', 'https:', 'chrome:', 'edge:']);

export function createNonce(length = 24): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let result = '';
  for (let index = 0; index < length; index += 1) {
    result += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return result;
}

export function buildWebviewContentSecurityPolicy(
  cspSource: string,
  nonce: string,
  options: WebviewContentSecurityPolicyOptions = {},
): string {
  const imageSources = new Set([cspSource, 'data:', ...(options.imageSources ?? [])]);
  const styleSources = new Set([cspSource, "'unsafe-inline'", ...(options.styleSources ?? [])]);
  const scriptSources = new Set([`'nonce-${nonce}'`, ...(options.scriptSources ?? [])]);
  const fontSources = new Set([cspSource, ...(options.fontSources ?? [])]);
  const connectSources = new Set(options.connectSources ?? []);

  return [
    "default-src 'none'",
    `img-src ${Array.from(imageSources).join(' ')}`,
    `style-src ${Array.from(styleSources).join(' ')}`,
    `script-src ${Array.from(scriptSources).join(' ')}`,
    `font-src ${Array.from(fontSources).join(' ')}`,
    `connect-src ${Array.from(connectSources).join(' ') || "'none'"}`,
  ].join('; ');
}

export function isSafeExternalUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return EXTERNAL_URL_PROTOCOLS.has(parsed.protocol);
  } catch {
    return false;
  }
}

export function isSafeHvigorIdentifier(value: string): boolean {
  return value.length > 0 && HVIGOR_IDENTIFIER_PATTERN.test(value);
}

export function isSafeOhpmPackageName(value: string): boolean {
  return value.length > 0 && OHPM_PACKAGE_PATTERN.test(value);
}

export function toSafeInteger(
  value: unknown,
  options: { min?: number; max?: number } = {},
): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
    return undefined;
  }

  if (options.min !== undefined && value < options.min) {
    return undefined;
  }

  if (options.max !== undefined && value > options.max) {
    return undefined;
  }

  return value;
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
