import { Worker } from 'node:worker_threads';
import type { UpgradeOccurrence } from './analyzer';

/** One worker per user-requested scan. Termination also settles the pending read,
 * so closing the panel cannot leave an awaited task or CPU work alive.
 */
export class AnalysisSession {
  private worker: Worker;
  private pending?: { resolve: (value: UpgradeOccurrence[]) => void; reject: (error: Error) => void };
  private timer?: ReturnType<typeof setTimeout>;
  cancelled = false;
  constructor(workerPath: string, private readonly timeoutMs = 15000) {
    this.worker = new Worker(workerPath, { resourceLimits: { maxOldGenerationSizeMb: 128 } });
    this.worker.on('message', (value: UpgradeOccurrence[]) => {
      clearTimeout(this.timer);
      this.pending?.resolve(value);
      this.pending = undefined;
    });
    this.worker.on('error', error => this.fail(error));
    this.worker.on('exit', () => this.fail(new Error('Analysis stopped.')));
  }
  analyze(text: string): Promise<UpgradeOccurrence[]> {
    if (this.cancelled || this.pending) return Promise.reject(new Error('Analysis unavailable.'));
    return new Promise((resolve, reject) => {
      this.pending = { resolve, reject };
      this.timer = setTimeout(() => {
        this.fail(new Error('Analysis timed out.'));
        void this.worker.terminate();
      }, this.timeoutMs);
      try { this.worker.postMessage(text); }
      catch (error) { this.fail(error instanceof Error ? error : new Error('Analysis unavailable.')); }
    });
  }
  private fail(error: Error): void {
    clearTimeout(this.timer);
    this.cancelled = true;
    this.pending?.reject(error);
    this.pending = undefined;
  }
  dispose(): void {
    this.fail(new Error('Analysis cancelled.'));
    void this.worker.terminate();
  }
}
