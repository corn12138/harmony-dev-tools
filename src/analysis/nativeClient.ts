import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  AnalysisDisposedError, TRACKED_FILE_KINDS, type NativeResourceDocumentResult,
  type ResourceDocument, type TrackedFile, type ImportDocument, type NativeImportDocumentResult,
} from './types';
import { normalizeFsPath } from './typescriptEngine';

export const NATIVE_PROTOCOL_VERSION = 1;
export const MAX_NATIVE_FRAME_BYTES = 8 * 1024 * 1024;
export const MAX_NATIVE_PATHS = 50_000;
export const MAX_NATIVE_DOCUMENTS = 5_000;
export const MAX_NATIVE_ENTRIES = 50_000;

export class NativeInputError extends Error {
  constructor(message: string) { super(message); this.name = 'NativeInputError'; }
}

export class NativeFaultError extends Error {
  constructor(message: string) { super(message); this.name = 'NativeFaultError'; }
}

export interface NativeBackend {
  classifyFiles(rootPath: string, paths: readonly string[]): Promise<TrackedFile[]>;
  parseResources(documents: readonly ResourceDocument[]): Promise<NativeResourceDocumentResult[]>;
  analyzeRouterImports?(documents: readonly ImportDocument[]): Promise<NativeImportDocumentResult[]>;
  dispose(): void;
}

type NativeMethod = 'hello' | 'classifyFiles' | 'parseResources' | 'analyzeRouterImports';

export interface NativeTimingSample {
  requestId: number;
  method: NativeMethod;
  phase: 'encode' | 'startupWait' | 'write' | 'responseWait' | 'decode' | 'validate';
  durationMs: number;
  bytes?: number;
  startup?: 'cold' | 'shared' | 'ready';
}

export interface NativeClientOptions {
  extensionPath: string;
  platform?: NodeJS.Platform;
  arch?: string;
  requestTimeoutMs?: number;
  maxFrameBytes?: number;
  spawnProcess?: (executable: string) => ChildProcessWithoutNullStreams;
  // Durations overlap: responseWait includes write/native/transport time, and
  // cold/shared startupWait includes the hello request. They are not additive.
  // write measures the synchronous call; decode includes complete-line assembly.
  observe?: (sample: NativeTimingSample) => void;
}

export function resolveBundledNativePath(
  extensionPath: string,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | undefined {
  if (!['darwin', 'linux', 'win32'].includes(platform) || !['arm64', 'x64'].includes(arch)) return undefined;
  return path.join(extensionPath, 'dist', 'native', `${platform}-${arch}`, `harmony-core${platform === 'win32' ? '.exe' : ''}`);
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

interface PendingRequest {
  method: NativeMethod;
  sentAt?: number;
  resolve: (value: NativeReply) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PreparedRequest {
  id: number;
  method: NativeMethod;
  frame: Buffer;
}

interface NativeReply {
  id: number;
  method: NativeMethod;
  result: unknown;
}

export class NativeAnalysisClient implements NativeBackend {
  private child?: ChildProcessWithoutNullStreams;
  private startup?: Promise<void>;
  private terminalError?: Error;
  private disposed = false;
  private nextId = 0;
  private ready = false;
  private readonly capabilities = new Set<string>();
  private activeRequests = 0;
  private readonly pending = new Map<number, PendingRequest>();
  private incoming: Buffer[] = [];
  private incomingBytes = 0;
  private readonly decoder = new TextDecoder('utf-8', { fatal: true });
  private readonly timeoutMs: number;
  private readonly frameLimit: number;

  constructor(private readonly options: NativeClientOptions) {
    this.timeoutMs = options.requestTimeoutMs ?? 5_000;
    this.frameLimit = options.maxFrameBytes ?? MAX_NATIVE_FRAME_BYTES;
  }

  async classifyFiles(rootPath: string, paths: readonly string[]): Promise<TrackedFile[]> {
    this.assertActive();
    if (paths.length === 0) return [];
    if (paths.length > MAX_NATIVE_PATHS) throw new NativeInputError('Too many paths for the native core.');
    const reply = await this.request('classifyFiles', { rootPath, paths });
    this.assertActive();
    const started = this.clock();
    try {
      const raw = reply.result;
      if (!record(raw) || !Array.isArray(raw.files) || raw.files.length > paths.length) {
        return this.protocolFault('Invalid native file result.');
      }
      const supplied = new Map<string, number>();
      for (const file of paths) {
        const normalized = normalizeFsPath(file);
        supplied.set(normalized, (supplied.get(normalized) ?? 0) + 1);
      }
      const files: TrackedFile[] = [];
      for (const file of raw.files) {
        if (!record(file) || typeof file.path !== 'string' || !supplied.get(file.path)
          || !TRACKED_FILE_KINDS.includes(file.kind as TrackedFile['kind'])
          || (file.module !== undefined && typeof file.module !== 'string')) {
          return this.protocolFault('Invalid native file entry.');
        }
        supplied.set(file.path, supplied.get(file.path)! - 1);
        files.push({ path: file.path, kind: file.kind as TrackedFile['kind'],
          ...(file.module === undefined ? {} : { module: file.module as string }) });
      }
      return files;
    } finally {
      this.measure(reply, 'validate', started);
    }
  }

  async parseResources(documents: readonly ResourceDocument[]): Promise<NativeResourceDocumentResult[]> {
    this.assertActive();
    if (documents.length === 0) return [];
    if (documents.length > MAX_NATIVE_DOCUMENTS) throw new NativeInputError('Too many documents for the native core.');
    const reply = await this.request('parseResources', { documents });
    this.assertActive();
    const started = this.clock();
    try {
      const raw = reply.result;
      if (!record(raw) || !Array.isArray(raw.documents) || raw.documents.length !== documents.length) {
        return this.protocolFault('Invalid native resource result.');
      }
      let count = 0;
      const results: NativeResourceDocumentResult[] = [];
      for (let index = 0; index < documents.length; index++) {
        const input = documents[index];
        const output = raw.documents[index];
        if (!record(output) || output.id !== input.id || !Array.isArray(output.entries)
          || (output.fallback !== undefined && output.fallback !== true)
          || (output.fallback === true && output.entries.length !== 0)) {
          return this.protocolFault('Native resource documents do not match the request.');
        }
        count += output.entries.length;
        if (count > MAX_NATIVE_ENTRIES) return this.protocolFault('Native resource result exceeds the entry limit.');
        const entries: NativeResourceDocumentResult['entries'] = [];
        for (const entry of output.entries) {
          if (!record(entry) || typeof entry.name !== 'string' || entry.type !== input.type
            || entry.key !== `app.${input.type}.${entry.name}`) {
            return this.protocolFault('Invalid native resource entry.');
          }
          entries.push({ key: entry.key as string, type: input.type, name: entry.name, value: entry.value });
        }
        results.push({ id: input.id, entries, ...(output.fallback === true ? { fallback: true as const } : {}) });
      }
      return results;
    } finally {
      this.measure(reply, 'validate', started);
    }
  }

  async analyzeRouterImports(documents: readonly ImportDocument[]): Promise<NativeImportDocumentResult[]> {
    this.assertActive();
    if (documents.length === 0) return [];
    if (documents.length > MAX_NATIVE_DOCUMENTS) throw new NativeInputError('Too many documents for the native core.');
    const reply = await this.request('analyzeRouterImports', { documents });
    this.assertActive();
    const started = this.clock();
    try {
      const raw = reply.result;
      if (!record(raw) || !Array.isArray(raw.documents) || raw.documents.length !== documents.length) {
        return this.protocolFault('Invalid native import result.');
      }
      let count = 0;
      return raw.documents.map((output: unknown, index: number) => {
        const input = documents[index];
        if (!record(output) || output.id !== input.id || !Array.isArray(output.occurrences)
          || (output.fallback !== undefined && output.fallback !== true)
          || (output.fallback === true && output.occurrences.length !== 0)) {
          return this.protocolFault('Native import documents do not match the request.');
        }
        count += output.occurrences.length;
        if (count > MAX_NATIVE_ENTRIES) return this.protocolFault('Native import result exceeds the entry limit.');
        let previous = -1;
        let cursor = 0;
        let line = 1;
        const occurrences = output.occurrences.map((item: unknown) => {
          if (!record(item) || !Number.isSafeInteger(item.offset) || !Number.isSafeInteger(item.line)
            || typeof item.offset !== 'number' || typeof item.line !== 'number'
            || item.offset <= previous || item.offset >= input.content.length || item.line < 1) {
            return this.protocolFault('Invalid native import location.');
          }
          const quote = input.content[item.offset];
          if ((quote !== "'" && quote !== '"')
            || input.content.slice(item.offset, item.offset + 14) !== `${quote}@ohos.router${quote}`) {
            return this.protocolFault('Native import location does not match the source.');
          }
          // VS Code and TypeScript use UTF-16 offsets and count CRLF as one line.
          // Advancing one cursor avoids rescanning long prefixes for every import.
          for (; cursor < item.offset; cursor++) {
            const char = input.content.charCodeAt(cursor);
            if (char === 13) {
              line++;
              if (input.content.charCodeAt(cursor + 1) === 10) cursor++;
            } else if (char === 10 || char === 0x2028 || char === 0x2029) line++;
          }
          if (line !== item.line) return this.protocolFault('Native import line does not match the source.');
          previous = item.offset;
          return { line: item.line, offset: item.offset };
        });
        return { id: input.id, occurrences, ...(output.fallback === true ? { fallback: true as const } : {}) };
      });
    } finally {
      this.measure(reply, 'validate', started);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.fail(new AnalysisDisposedError());
  }

  private assertActive(): void {
    if (this.disposed) throw new AnalysisDisposedError();
    if (this.terminalError) throw this.terminalError;
  }

  private async request(method: NativeMethod, params: unknown): Promise<NativeReply> {
    this.assertActive();
    // Include requests awaiting hello: each retained frame can occupy up to 8 MiB.
    if (this.activeRequests >= 32) throw new NativeInputError('Native request queue is full.');
    this.activeRequests++;
    try {
      const request = this.encodeRequest(method, params);
      const startup = this.ready ? 'ready' : this.startup ? 'shared' : 'cold';
      const started = this.clock();
      await this.ensureStarted();
      this.measure(request, 'startupWait', started, undefined, undefined, startup);
      this.assertActive();
      // Optional operations remain compatible with older bundled protocol-v1 cores.
      if (method === 'analyzeRouterImports' && !this.capabilities.has(method)) {
        throw new NativeInputError('Native core does not support import analysis.');
      }
      return await this.send(request);
    } finally {
      this.activeRequests--;
    }
  }

  private ensureStarted(): Promise<void> {
    if (!this.startup) {
      this.startup = this.start();
    }
    return this.startup;
  }

  private async start(): Promise<void> {
    try {
      this.assertActive();
      const executable = resolveBundledNativePath(this.options.extensionPath, this.options.platform, this.options.arch);
      if (!executable) throw new NativeFaultError('No bundled native core for this platform.');
      const spawnProcess = this.options.spawnProcess ?? ((file: string) => spawn(file, [], {
        shell: false, windowsHide: true, cwd: path.dirname(file), stdio: ['pipe', 'pipe', 'pipe'],
      }));
      const child = spawnProcess(executable);
      this.child = child;
      child.stdout.on('data', (chunk: Buffer) => this.receive(chunk));
      child.stderr.on('data', () => { /* Drain without retaining workspace-derived output. */ });
      child.on('error', () => this.fail(new NativeFaultError('Unable to start the native analysis core.')));
      child.on('exit', () => this.fail(new NativeFaultError('Native analysis core exited.')));
      child.stdin.on('error', () => this.fail(new NativeFaultError('Native analysis input closed.')));
      const { result: hello } = await this.send(this.encodeRequest('hello', {}));
      if (!record(hello) || hello.name !== 'harmony-core' || typeof hello.version !== 'string'
        || !Array.isArray(hello.capabilities) || !hello.capabilities.includes('classifyFiles')
        || !hello.capabilities.includes('parseResources') || hello.maxRequestBytes !== MAX_NATIVE_FRAME_BYTES) {
        throw new NativeFaultError('Native analysis handshake is incompatible.');
      }
      this.assertActive();
      for (const capability of hello.capabilities) if (typeof capability === 'string') this.capabilities.add(capability);
      this.ready = true;
    } catch (error) {
      const reason = error instanceof AnalysisDisposedError || error instanceof NativeFaultError
        ? error : new NativeFaultError('Native analysis startup failed.');
      this.fail(reason);
      throw reason;
    }
  }

  private encodeRequest(method: NativeMethod, params: unknown): PreparedRequest {
    const started = this.clock();
    const id = this.nextId++;
    const text = `${JSON.stringify({ protocol: NATIVE_PROTOCOL_VERSION, id, method, params })}\n`;
    // UTF-8 cannot be smaller than the JSON string's UTF-16 code-unit count.
    if (text.length > this.frameLimit) {
      throw new NativeInputError('Request exceeds the native frame limit.');
    }
    const frame = Buffer.from(text, 'utf8');
    if (frame.length > this.frameLimit) throw new NativeInputError('Request exceeds the native frame limit.');
    const request = { id, method, frame };
    this.measure(request, 'encode', started, frame.length);
    return request;
  }

  private send(request: PreparedRequest): Promise<NativeReply> {
    this.assertActive();
    const { id, method, frame } = request;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.fail(new NativeFaultError('Native analysis request timed out.')), this.timeoutMs);
      const sentAt = this.clock();
      this.pending.set(id, { resolve, reject, timer, method, sentAt });
      try {
        this.child!.stdin.write(frame, error => {
          if (error) this.fail(new NativeFaultError('Unable to write to the native analysis core.'));
        });
      } catch {
        this.fail(new NativeFaultError('Unable to write to the native analysis core.'));
      } finally {
        this.measure(request, 'write', sentAt, frame.length);
      }
    });
  }

  private receive(chunk: Buffer): void {
    if (this.terminalError) return;
    let offset = 0;
    while (offset < chunk.length) {
      const end = chunk.indexOf(10, offset);
      const length = (end < 0 ? chunk.length : end) - offset;
      const total = this.incomingBytes + length;
      if (total + 1 > this.frameLimit) {
        this.fail(new NativeFaultError('Native analysis response exceeds the frame limit.'));
        return;
      }
      const part = chunk.subarray(offset, offset + length);
      if (end < 0) {
        this.incoming.push(part);
        this.incomingBytes = total;
        return;
      }
      const receivedAt = this.clock();
      // Only unfinished lines retain chunks; each byte is scanned once and a
      // fragmented line is copied once, regardless of transport fragmentation.
      const line = this.incoming.length ? Buffer.concat([...this.incoming, part], total) : part;
      this.incoming = [];
      this.incomingBytes = 0;
      this.acceptLine(line, receivedAt);
      if (this.terminalError) return;
      offset = end + 1;
    }
  }

  private acceptLine(line: Buffer, receivedAt: number | undefined): void {
    let value: unknown;
    try { value = JSON.parse(this.decoder.decode(line)); }
    catch { this.fail(new NativeFaultError('Native analysis emitted invalid JSON or UTF-8.')); return; }
    if (!record(value) || value.protocol !== NATIVE_PROTOCOL_VERSION || !Number.isSafeInteger(value.id)
      || typeof value.id !== 'number' || value.id < 0 || !this.pending.has(value.id)
      || (Object.hasOwn(value, 'result') === Object.hasOwn(value, 'error'))) {
      this.fail(new NativeFaultError('Native analysis response does not match a pending request.'));
      return;
    }
    const pending = this.pending.get(value.id)!;
    const reply = { id: value.id, method: pending.method, result: value.result };
    this.measure(reply, 'decode', receivedAt, line.length + 1);
    this.measure(reply, 'responseWait', pending.sentAt, line.length + 1, receivedAt);
    this.pending.delete(value.id);
    clearTimeout(pending.timer);
    if (Object.hasOwn(value, 'error')) {
      if (!record(value.error) || typeof value.error.code !== 'string' || typeof value.error.message !== 'string') {
        pending.reject(new NativeFaultError('Invalid native analysis error.'));
        this.fail(new NativeFaultError('Invalid native analysis error.'));
        return;
      }
      if (['invalid_params', 'limit_exceeded', 'response_too_large', 'unsupported_input'].includes(value.error.code)) {
        pending.reject(new NativeInputError(`Native analysis cannot handle this input (${value.error.code}).`));
      } else {
        const error = new NativeFaultError(`Native analysis protocol error (${value.error.code}).`);
        pending.reject(error);
        this.fail(error);
        return;
      }
    } else {
      pending.resolve(reply);
    }
  }

  private clock(): number | undefined {
    return this.options.observe ? performance.now() : undefined;
  }

  private measure(
    request: { id: number; method: NativeMethod }, phase: NativeTimingSample['phase'],
    started: number | undefined, bytes?: number, finished?: number,
    startup?: NativeTimingSample['startup'],
  ): void {
    if (started === undefined) return;
    try {
      this.options.observe?.({ requestId: request.id, method: request.method, phase,
        durationMs: (finished ?? performance.now()) - started,
        ...(bytes === undefined ? {} : { bytes }), ...(startup === undefined ? {} : { startup }) });
    } catch { /* Instrumentation must not change analysis results. */ }
  }

  private protocolFault(message: string): never {
    const error = new NativeFaultError(message);
    this.fail(error);
    throw error;
  }

  private fail(error: Error): void {
    if (this.terminalError) return;
    this.terminalError = error;
    this.incoming = [];
    this.incomingBytes = 0;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    // A timed-out synchronous analysis cannot observe an in-band cancel until it
    // finishes. Terminating this owned process bounds cancellation and shutdown.
    this.child?.kill('SIGKILL');
  }
}
