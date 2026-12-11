export const TRACKED_FILE_KINDS = [
  'arkts', 'buildProfile', 'ohPackage', 'moduleJson', 'appJson',
  'hvigorConfig', 'hvigorScript', 'resource',
] as const;

export type TrackedFileKind = typeof TRACKED_FILE_KINDS[number];

export interface TrackedFile {
  path: string;
  kind: TrackedFileKind;
  module?: string;
}

export interface ResourceDocument {
  id: string;
  type: string;
  content: string;
}

export interface ParsedResourceEntry {
  key: string;
  type: string;
  // The legacy parser can retain a malformed name; native parsing only accepts strings.
  name: string;
  value?: unknown;
}

export interface ResourceDocumentResult {
  id: string;
  entries: ParsedResourceEntry[];
}

export interface NativeResourceDocumentResult extends ResourceDocumentResult {
  fallback?: true;
}

export interface ImportDocument {
  id: string;
  content: string;
}

export interface RouterImportOccurrence {
  line: number;
  offset: number;
}

export interface NativeImportDocumentResult {
  id: string;
  occurrences: RouterImportOccurrence[];
  fallback?: true;
}

export type AnalysisBackend = 'typescript' | 'rust' | 'fallback' | 'disposed';
export type OperationBackend = 'typescript' | 'rust' | 'mixed';

export interface AnalysisEngine {
  readonly backend: AnalysisBackend;
  readonly lastOperationBackend: OperationBackend | undefined;
  classifyFiles(rootPath: string, paths: readonly string[]): Promise<TrackedFile[]>;
  parseResources(documents: readonly ResourceDocument[]): Promise<ResourceDocumentResult[]>;
  dispose(): void;
}

export class AnalysisDisposedError extends Error {
  constructor() {
    super('Analysis engine has been disposed.');
    this.name = 'AnalysisDisposedError';
  }
}
