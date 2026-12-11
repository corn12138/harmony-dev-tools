const EXCLUDED_DIRECTORIES = new Set(['build', '.hvigor', 'oh_modules', 'node_modules', '.git']);

export const INDEX_EXCLUDE_GLOB = '**/{build,.hvigor,oh_modules,node_modules,.git}/**';

export function isIndexableFile(rootPath: string, fsPath: string): boolean {
  const root = rootPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const file = fsPath.replace(/\\/g, '/');
  if (!file.startsWith(`${root}/`)) {
    return false;
  }

  // Match directories relative to the workspace: a checkout itself may live under build/.
  const directories = file.slice(root.length + 1).split('/').slice(0, -1);
  return !directories.some((directory) => EXCLUDED_DIRECTORIES.has(directory));
}

export class IndexRebuildScheduler {
  private version = 0;
  private disposed = false;
  private running?: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly scan: (isCurrent: () => boolean) => Promise<void>) {}

  request(): Promise<void> {
    if (this.disposed) {
      return Promise.resolve();
    }
    this.clearTimer();
    this.version += 1;
    if (!this.running) {
      // Invalidation alone cannot bound searches already in flight. All requests share
      // one scan, followed by at most one pass for requests received during that scan.
      this.running = Promise.resolve().then(async () => {
        try {
          let version: number;
          do {
            if (this.disposed) {
              return;
            }
            version = this.version;
            await this.scan(() => !this.disposed && version === this.version);
          } while (!this.disposed && version !== this.version);
        } finally {
          this.running = undefined;
        }
      });
    }
    return this.running;
  }

  schedule(): void {
    if (this.disposed) {
      return;
    }
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.request().catch((error) => console.warn('[HarmonyOS] Index refresh failed', error));
    }, 200);
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimer();
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
}
