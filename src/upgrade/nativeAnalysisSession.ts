import { existsSync } from 'node:fs';
import { NativeAnalysisClient, NativeInputError, resolveBundledNativePath, type NativeBackend } from '../analysis/nativeClient';
import { AnalysisSession } from './analysisSession';
import type { UpgradeOccurrence } from './analyzer';

export interface UpgradeAnalyzer {
  readonly cancelled: boolean;
  analyze(text: string): Promise<UpgradeOccurrence[]>;
  dispose(): void;
}

export interface NativeUpgradeOptions {
  extensionPath: string;
  canUseNative: () => boolean;
  createNativeClient?: () => NativeBackend;
  createFallback?: () => UpgradeAnalyzer;
}

/** A manual advisor scan owns its process so cancellation stops its computation
 * without interrupting resource or project indexes using the shared engine.
 */
export class NativeUpgradeAnalysisSession implements UpgradeAnalyzer {
  private native?: NativeBackend;
  private fallback?: UpgradeAnalyzer;
  private nativeFailed = false;
  private pending = false;
  cancelled = false;
  lastOperationBackend?: 'rust' | 'typescript';

  constructor(private readonly workerPath: string, private readonly options: NativeUpgradeOptions) {}

  async analyze(text: string): Promise<UpgradeOccurrence[]> {
    this.assertActive();
    if (this.pending) throw new Error('Analysis unavailable.');
    this.pending = true;
    try {
      if (!this.options.canUseNative()) this.releaseNative();
      else if (!this.nativeFailed) {
        try {
          const binary = resolveBundledNativePath(this.options.extensionPath);
          if (!this.native && (this.options.createNativeClient || (binary && existsSync(binary)))) {
            this.native = this.options.createNativeClient?.()
              ?? new NativeAnalysisClient({ extensionPath: this.options.extensionPath });
          }
          if (this.native?.analyzeRouterImports) {
            const [result] = await this.native.analyzeRouterImports([{ id: 'source', content: text }]);
            this.assertActive();
            if (this.options.canUseNative() && !result.fallback) {
              this.lastOperationBackend = 'rust';
              return result.occurrences;
            }
            if (!this.options.canUseNative()) this.releaseNative();
          }
        } catch (error) {
          this.assertActive();
          // Unsupported syntax and bounded inputs are per-document fallback;
          // a failed process is retired for the remainder of this manual scan.
          if (!(error instanceof NativeInputError)) {
            this.nativeFailed = true;
            this.releaseNative();
          }
        }
      }
      this.assertActive();
      this.fallback ??= this.options.createFallback?.() ?? new AnalysisSession(this.workerPath);
      const result = await this.fallback.analyze(text);
      this.assertActive();
      this.lastOperationBackend = 'typescript';
      return result;
    } finally {
      this.pending = false;
    }
  }

  dispose(): void {
    if (this.cancelled) return;
    this.cancelled = true;
    this.releaseNative();
    this.fallback?.dispose();
  }

  private assertActive(): void {
    if (this.cancelled) throw new Error('Analysis cancelled.');
  }

  private releaseNative(): void {
    this.native?.dispose();
    this.native = undefined;
  }
}
