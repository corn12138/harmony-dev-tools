import { existsSync } from 'node:fs';
import { NativeAnalysisClient, NativeInputError, resolveBundledNativePath, type NativeBackend } from './nativeClient';
import { TypeScriptAnalysisEngine, parseResourceDocument } from './typescriptEngine';
import {
  AnalysisDisposedError, type AnalysisBackend, type AnalysisEngine, type OperationBackend,
  type ResourceDocument, type ResourceDocumentResult, type TrackedFile,
} from './types';

export interface AnalysisEngineOptions {
  extensionPath: string;
  canUseNative: () => boolean;
  log?: (message: string) => void;
  nativeAvailable?: () => boolean;
  createNativeClient?: () => NativeBackend;
}

export class HybridAnalysisEngine implements AnalysisEngine {
  private readonly typescript = new TypeScriptAnalysisEngine();
  private native?: NativeBackend;
  private disposed = false;
  private nativeFailed = false;
  private activeBackend: AnalysisBackend = 'typescript';
  lastOperationBackend: OperationBackend | undefined;

  constructor(private readonly options: AnalysisEngineOptions) {}

  get backend(): AnalysisBackend { return this.activeBackend; }

  async classifyFiles(rootPath: string, paths: readonly string[]): Promise<TrackedFile[]> {
    this.assertActive();
    if (paths.length === 0) return [];
    const native = this.getNative();
    if (native) {
      try {
        const result = await native.classifyFiles(rootPath, paths);
        this.assertActive();
        if (this.acceptNativeResult(native)) {
          this.selectBackend('rust');
          this.lastOperationBackend = 'rust';
          return result;
        }
      } catch (error) {
        this.handleNativeError(error, native);
      }
    }
    this.assertActive();
    this.lastOperationBackend = 'typescript';
    return this.typescript.classifyFiles(rootPath, paths);
  }

  async parseResources(documents: readonly ResourceDocument[]): Promise<ResourceDocumentResult[]> {
    this.assertActive();
    if (documents.length === 0) return [];
    const native = this.getNative();
    if (native) {
      try {
        const result = await native.parseResources(documents);
        this.assertActive();
        if (this.acceptNativeResult(native)) {
          this.selectBackend('rust');
          this.lastOperationBackend = result.some(document => document.fallback) ? 'mixed' : 'rust';
          return result.map((document, index) => document.fallback
            ? parseResourceDocument(documents[index])
            : { id: document.id, entries: document.entries });
        }
      } catch (error) {
        this.handleNativeError(error, native);
      }
    }
    this.assertActive();
    this.lastOperationBackend = 'typescript';
    return this.typescript.parseResources(documents);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.activeBackend = 'disposed';
    this.native?.dispose();
    this.native = undefined;
    this.typescript.dispose();
  }

  private assertActive(): void {
    if (this.disposed) throw new AnalysisDisposedError();
  }

  private getNative(): NativeBackend | undefined {
    if (!this.options.canUseNative()) {
      this.native?.dispose();
      this.native = undefined;
      if (!this.nativeFailed) this.selectBackend('typescript');
      return undefined;
    }
    if (this.nativeFailed) return undefined;
    if (!this.native) {
      const binary = resolveBundledNativePath(this.options.extensionPath);
      const available = this.options.nativeAvailable?.() ?? (binary !== undefined && existsSync(binary));
      if (!available) return undefined;
      try {
        this.native = this.options.createNativeClient?.() ?? new NativeAnalysisClient({ extensionPath: this.options.extensionPath });
      } catch {
        this.nativeFailed = true;
        this.selectBackend('fallback');
      }
    }
    return this.native;
  }

  private handleNativeError(error: unknown, client: NativeBackend): void {
    // Disposal must settle work rather than running a second analysis after the
    // owner closed its workspace. Input-specific limits do not disable future work.
    this.assertActive();
    if (client !== this.native) return;
    if (error instanceof NativeInputError) return;
    this.nativeFailed = true;
    this.native?.dispose();
    this.native = undefined;
    this.selectBackend('fallback');
  }

  private acceptNativeResult(client: NativeBackend): boolean {
    if (!this.options.canUseNative()) {
      this.native?.dispose();
      this.native = undefined;
      if (!this.nativeFailed) this.selectBackend('typescript');
      return false;
    }
    return this.native === client && !this.nativeFailed;
  }

  private selectBackend(backend: AnalysisBackend): void {
    if (this.activeBackend === backend) return;
    this.activeBackend = backend;
    const message = backend === 'rust' ? 'Analysis engine: bundled Rust core active.'
      : backend === 'fallback' ? 'Analysis engine: native core unavailable; using TypeScript for this session.'
        : 'Analysis engine: TypeScript active.';
    try { this.options.log?.(message); } catch { /* Logging cannot change analysis results. */ }
  }
}

let sharedEngine: AnalysisEngine = new TypeScriptAnalysisEngine();

export function initializeAnalysisEngine(options: AnalysisEngineOptions): AnalysisEngine {
  sharedEngine.dispose();
  sharedEngine = new HybridAnalysisEngine(options);
  return sharedEngine;
}

export function getAnalysisEngine(): AnalysisEngine { return sharedEngine; }

export function disposeAnalysisEngine(): void {
  // Retain the disposed instance so late provider callbacks cannot recreate an
  // engine. The next extension activation explicitly installs a fresh owner.
  sharedEngine.dispose();
}
