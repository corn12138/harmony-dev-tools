import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export const HM_MCP_PROTOCOL_VERSION = '2025-06-18';
export const HM_MCP_OWNER = 'vscode';

const DEFAULT_TIMEOUT_MS = 30_000;
// Builds, installs and the wait for the first screen all happen inside one hm_dev_deploy call.
const TOOL_TIMEOUTS_MS: Record<string, number> = {
  hm_dev_deploy: 10 * 60_000,
  hm_flow_run: 5 * 60_000,
  hm_run_steps: 2 * 60_000,
};

export interface HmToolResult {
  text: string;
  structured?: unknown;
  isError: boolean;
  images: { data: string; mimeType: string }[];
}

export interface HmToolInfo {
  name: string;
  description?: string;
}

export class HmMcpUnavailableError extends Error {
  constructor(message: string) { super(message); this.name = 'HmMcpUnavailableError'; }
}

export class HmMcpCancelledError extends Error {
  constructor(method: string) { super(`hm-mcp ${method} was cancelled.`); this.name = 'HmMcpCancelledError'; }
}

export interface HmMcpClientOptions {
  executable: string;
  target?: string;
  defaultTimeoutMs?: number;
  spawnProcess?: (executable: string, env: NodeJS.ProcessEnv) => ChildProcessWithoutNullStreams;
  /** Decides whether a crashed server is started again on the next call. */
  shouldRestart?: (crashTimes: readonly number[], now: number) => boolean;
}

interface QueuedCall {
  method: string;
  params: unknown;
  timeoutMs: number;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

export function resolveHmMcpPath(configured: string | undefined, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const exe = process.platform === 'win32' ? 'hm-mcp.exe' : 'hm-mcp';
  const candidates = [
    configured?.trim() || undefined,
    path.join(os.homedir(), '.local', 'bin', exe),
    path.join(env.CARGO_HOME ?? path.join(os.homedir(), '.cargo'), 'bin', exe),
    // install.ps1 adds this to the user PATH, which an already running VS Code does not see.
    ...(env.LOCALAPPDATA ? [path.join(env.LOCALAPPDATA, 'HarmonyOS-use', 'current', exe)] : []),
    ...(env.PATH ?? '').split(path.delimiter).filter(Boolean).map((dir) => path.join(dir, exe)),
  ];
  return candidates.find((file) => file && fs.existsSync(file));
}

/**
 * hm-mcp handles one request at a time on stdin and has no cancellation, so calls are
 * queued here: a timeout then measures the call itself, not the calls waiting ahead of it.
 */
export class HmMcpClient {
  private child?: ChildProcessWithoutNullStreams;
  private startup?: Promise<void>;
  private queue: QueuedCall[] = [];
  private inflight?: { id: number; call: QueuedCall; timer: ReturnType<typeof setTimeout> };
  private nextId = 1;
  private buffer = '';
  private tools?: HmToolInfo[];
  private crashTimes: number[] = [];
  private disposed = false;

  constructor(private readonly options: HmMcpClientOptions) {}

  async listTools(): Promise<HmToolInfo[]> {
    if (!this.tools) {
      const result = await this.request('tools/list', {}) as { tools?: HmToolInfo[] };
      this.tools = Array.isArray(result?.tools) ? result.tools : [];
    }
    return this.tools;
  }

  /** Aborting a waiting call only drops that call; aborting the running one restarts hm-mcp and keeps the queue. */
  async callTool(name: string, args: Record<string, unknown> = {}, signal?: AbortSignal): Promise<HmToolResult> {
    const timeout = TOOL_TIMEOUTS_MS[name] ?? this.options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    const raw = await this.request('tools/call', { name, arguments: args }, timeout, signal) as {
      content?: { type: string; text?: string; data?: string; mimeType?: string }[];
      structuredContent?: unknown;
      isError?: boolean;
    };
    const content = Array.isArray(raw?.content) ? raw.content : [];
    return {
      text: content.filter((c) => c.type === 'text').map((c) => c.text ?? '').join('\n'),
      structured: raw?.structuredContent,
      isError: raw?.isError === true,
      images: content.filter((c) => c.type === 'image' && c.data)
        .map((c) => ({ data: c.data!, mimeType: c.mimeType ?? 'image/png' })),
    };
  }

  /** Closing stdin lets hm-mcp release its device lease before exiting. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.failAll(new HmMcpUnavailableError('hm-mcp client disposed.'));
    this.stopChild();
  }

  private request(method: string, params: unknown, timeoutMs = DEFAULT_TIMEOUT_MS, signal?: AbortSignal): Promise<unknown> {
    if (this.disposed) return Promise.reject(new HmMcpUnavailableError('hm-mcp client disposed.'));
    if (signal?.aborted) return Promise.reject(new HmMcpCancelledError(method));
    return new Promise((resolve, reject) => {
      const call: QueuedCall = { method, params, timeoutMs, resolve, reject };
      signal?.addEventListener('abort', () => this.cancel(call), { once: true });
      this.queue.push(call);
      void this.pump();
    });
  }

  private cancel(call: QueuedCall): void {
    const waiting = this.queue.indexOf(call);
    if (waiting >= 0) {
      this.queue.splice(waiting, 1);
      call.reject(new HmMcpCancelledError(call.method));
    } else if (this.inflight?.call === call) {
      this.abandonInflight(new HmMcpCancelledError(call.method));
    }
  }

  /** hm-mcp cannot cancel a call; closing it stops hvigor/hdc children and frees the device lease. */
  private abandonInflight(error: Error): void {
    const current = this.inflight;
    if (!current) return;
    clearTimeout(current.timer);
    this.inflight = undefined;
    current.call.reject(error);
    this.stopChild();
    void this.pump();
  }

  private async pump(): Promise<void> {
    if (this.inflight || this.queue.length === 0) return;
    try {
      await this.ensureStarted();
    } catch (error) {
      this.failAll(error as Error);
      return;
    }
    if (this.inflight || this.queue.length === 0) return;
    this.send(this.queue.shift()!);
  }

  private send(call: QueuedCall): void {
    const id = this.nextId++;
    const timer = setTimeout(
      () => this.abandonInflight(new HmMcpUnavailableError(`hm-mcp ${call.method} timed out after ${call.timeoutMs} ms.`)),
      call.timeoutMs,
    );
    this.inflight = { id, call, timer };
    this.child!.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: call.method, params: call.params })}\n`);
  }

  private ensureStarted(): Promise<void> {
    if (this.child && this.startup) return this.startup;
    const now = Date.now();
    if (this.crashTimes.length > 0 && !(this.options.shouldRestart ?? defaultShouldRestart)(this.crashTimes, now)) {
      return Promise.reject(new HmMcpUnavailableError('hm-mcp keeps exiting; check `hmos doctor`.'));
    }
    const env = { ...process.env, HMOS_OWNER: HM_MCP_OWNER, ...(this.options.target ? { HMOS_TARGET: this.options.target } : {}) };
    const child = (this.options.spawnProcess ?? defaultSpawn)(this.options.executable, env);
    this.child = child;
    this.buffer = '';
    this.tools = undefined;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.onData(chunk));
    child.on('error', (error) => this.onExit(child, error));
    child.on('exit', (code) => this.onExit(child, new HmMcpUnavailableError(`hm-mcp exited with code ${code}.`)));

    let resolveStartup!: () => void;
    let rejectStartup!: (error: Error) => void;
    // Assigned before the first write: a reply can arrive synchronously and pump again.
    this.startup = new Promise<void>((resolve, reject) => { resolveStartup = resolve; rejectStartup = reject; });
    const id = this.nextId++;
    const timer = setTimeout(() => {
      this.inflight = undefined;
      this.stopChild();
      rejectStartup(new HmMcpUnavailableError('hm-mcp did not answer initialize.'));
    }, 10_000);
    this.inflight = {
      id, timer,
      call: {
        method: 'initialize', params: {}, timeoutMs: 10_000,
        resolve: () => {
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
          resolveStartup();
        },
        reject: rejectStartup,
      },
    };
    child.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0', id, method: 'initialize',
      params: { protocolVersion: HM_MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'harmony-vscode', version: '1' } },
    })}\n`);
    return this.startup;
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let newline: number;
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (!line) continue;
      let message: { id?: number; result?: unknown; error?: { message?: string } };
      try { message = JSON.parse(line); } catch { continue; }
      const current = this.inflight;
      if (!current || message.id !== current.id) continue;
      clearTimeout(current.timer);
      this.inflight = undefined;
      if (message.error) current.call.reject(new Error(message.error.message ?? 'hm-mcp error'));
      else current.call.resolve(message.result);
      void this.pump();
    }
  }

  private onExit(child: ChildProcessWithoutNullStreams, error: Error): void {
    if (child !== this.child) return;
    this.child = undefined;
    this.startup = undefined;
    if (this.disposed) return;
    this.crashTimes.push(Date.now());
    if (this.inflight) {
      clearTimeout(this.inflight.timer);
      this.inflight.call.reject(error);
      this.inflight = undefined;
    }
    void this.pump();
  }

  private stopChild(): void {
    const child = this.child;
    this.child = undefined;
    this.startup = undefined;
    if (!child) return;
    child.stdin.end();
    setTimeout(() => { if (child.exitCode === null) child.kill(); }, 2_000).unref?.();
  }

  private failAll(error: Error): void {
    if (this.inflight) {
      clearTimeout(this.inflight.timer);
      this.inflight.call.reject(error);
      this.inflight = undefined;
    }
    for (const call of this.queue.splice(0)) call.reject(error);
  }
}

function defaultSpawn(executable: string, env: NodeJS.ProcessEnv): ChildProcessWithoutNullStreams {
  return spawn(executable, [], { env, stdio: 'pipe', windowsHide: true });
}

/**
 * Called after hm-mcp has exited unexpectedly at least once, before starting it again.
 * crashTimes holds the epoch-ms of every unexpected exit so far, oldest first.
 */
export function defaultShouldRestart(crashTimes: readonly number[], now: number): boolean {
  // An unplugged cable ends one session; three exits within a minute point at a broken install instead.
  return crashTimes.filter((at) => now - at < 60_000).length < 3;
}
