import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  MAX_NATIVE_FRAME_BYTES, NativeAnalysisClient, NativeFaultError, NativeInputError, resolveBundledNativePath,
  type NativeTimingSample,
} from '../src/analysis/nativeClient';
import { AnalysisDisposedError } from '../src/analysis/types';

const hello = { name: 'harmony-core', version: '0.1.0', capabilities: ['classifyFiles', 'parseResources'], maxRequestBytes: MAX_NATIVE_FRAME_BYTES };
const source = '/project/entry/src/main/ets/Index.ets';
const result = { files: [{ path: source, kind: 'arkts', module: 'entry' }] };
const clients: NativeAnalysisClient[] = [];

function fakeProcess(handle: (request: any) => Record<string, unknown> | undefined = () => ({ result })) {
  const child = new EventEmitter() as EventEmitter & {
    stdin: Writable; stdout: PassThrough; stderr: PassThrough; kill: ReturnType<typeof vi.fn>;
  };
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn(() => { child.emit('exit', null, 'SIGKILL'); return true; });
  const requests: any[] = [];
  child.stdin = new Writable({
    write(chunk, _encoding, callback) {
      const request = JSON.parse(chunk.toString());
      requests.push(request);
      const response = handle(request);
      callback();
      if (response) queueMicrotask(() => child.stdout.write(`${JSON.stringify({ protocol: 1, id: request.id, ...response })}\n`));
    },
  });
  return { child, requests, spawnProcess: vi.fn(() => child as unknown as ChildProcessWithoutNullStreams) };
}

function fixture(handle?: (request: any) => Record<string, unknown> | undefined, options = {}, capabilities = hello.capabilities) {
  const fake = fakeProcess(request => request.method === 'hello' ? { result: { ...hello, capabilities } } : handle ? handle(request) : { result });
  const client = new NativeAnalysisClient({ extensionPath: '/extension', spawnProcess: fake.spawnProcess, ...options });
  clients.push(client);
  return { ...fake, client };
}

async function flush(): Promise<void> {
  for (let index = 0; index < 8; index++) await Promise.resolve();
}

afterEach(() => {
  clients.splice(0).forEach(client => client.dispose());
  vi.useRealTimers();
});

describe('native core process protocol', () => {
  it('treats optional import support as an input fallback on an older core', async () => {
    const { client, requests, child } = fixture();
    await expect(client.analyzeRouterImports([{ id: 'source', content: '' }])).rejects.toBeInstanceOf(NativeInputError);
    expect(requests.map(request => request.method)).toEqual(['hello']);
    expect(child.kill).not.toHaveBeenCalled();
    expect(await client.classifyFiles('/project', [source])).toEqual(result.files);
  });

  it('validates import UTF-16 offsets and TS line endings without parsing the source again', async () => {
    const content = "// 😀\r\nimport r from '@ohos.router';\u2028import '@ohos.router';";
    const occurrences = [{ line: 2, offset: content.indexOf("'@ohos.router'") },
      { line: 3, offset: content.lastIndexOf("'@ohos.router'") }];
    const { client } = fixture(() => ({ result: { documents: [{ id: 'source', occurrences }] } }), {},
      [...hello.capabilities, 'analyzeRouterImports']);
    expect(await client.analyzeRouterImports([{ id: 'source', content }])).toEqual([{ id: 'source', occurrences }]);
  });

  it.each([
    { id: 'different', occurrences: [] },
    { id: 'source', occurrences: [], fallback: false },
    { id: 'source', occurrences: [{ line: 1, offset: 7 }], fallback: true },
    { id: 'source', occurrences: [{ line: 2, offset: 7 }] },
    { id: 'source', occurrences: [{ line: 1, offset: -1 }] },
    { id: 'source', occurrences: [{ line: 1, offset: 8 }] },
    { id: 'source', occurrences: [{ line: 1, offset: 7 }, { line: 1, offset: 7 }] },
  ])('retires malformed import replies: %j', output => {
    const { client } = fixture(() => ({ result: { documents: [output] } }), {},
      [...hello.capabilities, 'analyzeRouterImports']);
    return expect(client.analyzeRouterImports([{ id: 'source', content: "import '@ohos.router';" }]))
      .rejects.toBeInstanceOf(NativeFaultError);
  });

  it('resolves only platform-specific bundled executables', () => {
    expect(resolveBundledNativePath('/extension', 'darwin', 'arm64')).toBe('/extension/dist/native/darwin-arm64/harmony-core');
    expect(resolveBundledNativePath('/extension', 'win32', 'x64')).toBe('/extension/dist/native/win32-x64/harmony-core.exe');
    expect(resolveBundledNativePath('/extension', 'freebsd', 'x64')).toBeUndefined();
    expect(resolveBundledNativePath('/extension', 'linux', 's390x')).toBeUndefined();
  });

  it('shares one startup handshake across concurrent requests and correlates results', async () => {
    const { client, spawnProcess, requests } = fixture();
    const values = await Promise.all(Array.from({ length: 10 }, () => client.classifyFiles('/project', [source])));
    expect(values).toEqual(Array.from({ length: 10 }, () => result.files));
    expect(spawnProcess).toHaveBeenCalledOnce();
    expect(requests.filter(request => request.method === 'hello')).toHaveLength(1);
    expect(new Set(requests.map(request => request.id)).size).toBe(11);
    expect(requests.every(request => request.protocol === 1)).toBe(true);
  });

  it('does not spawn for empty or oversized input', async () => {
    const { client, spawnProcess } = fixture(undefined, { maxFrameBytes: 512 });
    expect(await client.classifyFiles('/project', [])).toEqual([]);
    expect(await client.parseResources([])).toEqual([]);
    await expect(client.parseResources([{ id: 'x', type: 'string', content: ' '.repeat(1000) }])).rejects.toBeInstanceOf(NativeInputError);
    expect(spawnProcess).not.toHaveBeenCalled();
    expect(await client.classifyFiles('/project', [source])).toEqual(result.files);
  });

  it('encodes each application request once before startup and reuses the frame', async () => {
    let reads = 0;
    const document = { id: 'once', type: 'string', get content() { reads++; return '{}'; } };
    const { client, requests } = fixture(() => ({ result: { documents: [{ id: 'once', entries: [] }] } }));
    expect(await client.parseResources([document])).toEqual([{ id: 'once', entries: [] }]);
    expect(reads).toBe(1);
    expect(requests.map(request => request.method)).toEqual(['hello', 'parseResources']);
    expect(new Set(requests.map(request => request.id)).size).toBe(2);
  });

  it('bounds requests waiting for the shared handshake before encoding more input', async () => {
    const fake = fakeProcess(request => request.method === 'hello' ? undefined : { result });
    const client = new NativeAnalysisClient({ extensionPath: '/extension', spawnProcess: fake.spawnProcess });
    clients.push(client);
    const pending = Promise.all(Array.from({ length: 32 }, () => client.classifyFiles('/project', [source])));
    let reads = 0;
    const document = { id: 'full', type: 'string', get content() { reads++; return '{}'; } };
    await expect(client.parseResources([document])).rejects.toThrow('queue is full');
    expect(reads).toBe(0);
    expect(fake.requests.map(request => request.method)).toEqual(['hello']);
    fake.child.stdout.write(`${JSON.stringify({ protocol: 1, id: fake.requests[0].id, result: hello })}\n`);
    expect(await pending).toHaveLength(32);
    expect(await client.classifyFiles('/project', [source])).toEqual(result.files);
    expect(fake.spawnProcess).toHaveBeenCalledOnce();
  });

  it('checks the UTF-8 byte limit before spawning and accepts the exact request boundary', async () => {
    const limit = 512;
    const { client, spawnProcess, requests } = fixture(() => ({ result: { documents: [{ id: 'x', entries: [] }] } }),
      { maxFrameBytes: limit });
    await expect(client.parseResources([{ id: 'x', type: 'string', content: '汉'.repeat(180) }])).rejects.toBeInstanceOf(NativeInputError);
    expect(spawnProcess).not.toHaveBeenCalled();
    const base = { protocol: 1, id: 1, method: 'parseResources', params: {
      documents: [{ id: 'x', type: 'string', content: '' }],
    } };
    base.params.documents[0].content = 'x'.repeat(limit - Buffer.byteLength(JSON.stringify(base)) - 1);
    await expect(client.parseResources(base.params.documents)).resolves.toEqual([{ id: 'x', entries: [] }]);
    expect(Buffer.byteLength(JSON.stringify(requests.at(-1))) + 1).toBe(limit);
    base.params.documents[0].content += 'x';
    await expect(client.parseResources(base.params.documents)).rejects.toBeInstanceOf(NativeInputError);
    expect(spawnProcess).toHaveBeenCalledOnce();
  });

  it('accepts framed Unicode responses split across arbitrary byte boundaries', async () => {
    const { client, child, requests } = fixture(() => undefined);
    const pending = client.parseResources([{ id: '中文', type: 'string', content: '{}' }]);
    await flush();
    const request = requests.at(-1);
    expect(request.method).toBe('parseResources');
    const bytes = Buffer.from(JSON.stringify({ protocol: 1, id: request.id, result: {
      documents: [{ id: '中文', entries: [{ key: 'app.string.标题', type: 'string', name: '标题', value: { text: '你好' } }] }],
    } }) + '\n');
    for (let offset = 0; offset < bytes.length; offset += 7) child.stdout.write(bytes.subarray(offset, offset + 7));
    expect((await pending)[0].entries[0].value).toEqual({ text: '你好' });
  });

  it('correlates coalesced out-of-order frames and retains only an unfinished tail', async () => {
    const { client, child, requests } = fixture(() => undefined, { maxFrameBytes: 256 });
    const first = client.classifyFiles('/project', [source]);
    const second = client.classifyFiles('/project', [source]);
    const third = client.classifyFiles('/project', [source]);
    await flush();
    const application = requests.filter(request => request.method !== 'hello');
    const response = (index: number, files: unknown[]) => Buffer.from(`${JSON.stringify({
      protocol: 1, id: application[index].id, result: { files },
    })}\n`);
    const middle = response(1, result.files);
    const last = response(2, []);
    const initial = response(0, result.files);
    expect(Buffer.concat([middle, last, initial]).length).toBeGreaterThan(256);
    child.stdout.write(Buffer.concat([middle, last.subarray(0, 12)]));
    child.stdout.write(Buffer.concat([last.subarray(12), initial]));
    expect(await Promise.all([first, second, third])).toEqual([result.files, result.files, []]);
  });

  it('accepts a response at the frame limit when delivered one byte at a time', async () => {
    const limit = 512;
    const { client, child, requests } = fixture(() => undefined, { maxFrameBytes: limit });
    const pending = client.classifyFiles('/project', [source]);
    await flush();
    const response = { protocol: 1, id: requests.at(-1).id, result, padding: '' };
    response.padding = 'x'.repeat(limit - Buffer.byteLength(JSON.stringify(response)) - 1);
    const bytes = Buffer.from(`${JSON.stringify(response)}\n`);
    expect(bytes.length).toBe(limit);
    for (let index = 0; index < bytes.length; index++) child.stdout.write(bytes.subarray(index, index + 1));
    expect(await pending).toEqual(result.files);
    expect(child.kill).not.toHaveBeenCalled();
  });

  it('rejects a newline-terminated response one byte beyond the frame limit', async () => {
    const limit = 512;
    const { client, child, requests } = fixture(() => undefined, { maxFrameBytes: limit });
    const rejected = expect(client.classifyFiles('/project', [source])).rejects.toThrow('frame limit');
    await flush();
    const response = { protocol: 1, id: requests.at(-1).id, result, padding: '' };
    response.padding = 'x'.repeat(limit - Buffer.byteLength(JSON.stringify(response)));
    child.stdout.write(`${JSON.stringify(response)}\n`);
    await rejected;
    expect(child.kill).toHaveBeenCalledOnce();
  });

  it('reports content-free optional timings and separates cold, shared, and ready startup waits', async () => {
    const samples: NativeTimingSample[] = [];
    const { client } = fixture(undefined, { observe: (sample: NativeTimingSample) => samples.push(sample) });
    await Promise.all([client.classifyFiles('/project', [source]), client.classifyFiles('/project', [source])]);
    await client.classifyFiles('/project', [source]);
    expect(samples.filter(sample => sample.phase === 'startupWait').map(sample => sample.startup))
      .toEqual(['cold', 'shared', 'ready']);
    const application = samples.filter(sample => sample.method === 'classifyFiles');
    for (const id of new Set(application.map(sample => sample.requestId))) {
      expect(application.filter(sample => sample.requestId === id).map(sample => sample.phase).sort())
        .toEqual(['decode', 'encode', 'responseWait', 'startupWait', 'validate', 'write']);
    }
    expect(samples.every(sample => sample.durationMs >= 0 && Number.isFinite(sample.durationMs))).toBe(true);
    expect(JSON.stringify(samples)).not.toContain('/project');
    const throwing = fixture(undefined, { observe: () => { throw new Error('observer'); } });
    expect(await throwing.client.classifyFiles('/project', [source])).toEqual(result.files);
  });

  it('keeps input-limit errors local to the request', async () => {
    let first = true;
    const { client, child } = fixture(() => {
      if (first) { first = false; return { error: { code: 'limit_exceeded', message: 'large input' } }; }
      return { result };
    });
    await expect(client.classifyFiles('/project', [source])).rejects.toBeInstanceOf(NativeInputError);
    expect(await client.classifyFiles('/project', [source])).toEqual(result.files);
    expect(child.kill).not.toHaveBeenCalled();
  });

  it('rejects document mismatches instead of attaching resources to another file', async () => {
    const { client, child } = fixture(() => ({ result: { documents: [{ id: 'other', entries: [] }] } }));
    await expect(client.parseResources([{ id: 'expected', type: 'string', content: '{}' }])).rejects.toBeInstanceOf(NativeFaultError);
    expect(child.kill).toHaveBeenCalledOnce();
  });

  it('rejects file paths absent from the request', async () => {
    const { client, child } = fixture(() => ({ result: { files: [{ path: '/other/Index.ets', kind: 'arkts' }] } }));
    await expect(client.classifyFiles('/project', [source])).rejects.toBeInstanceOf(NativeFaultError);
    expect(child.kill).toHaveBeenCalledOnce();
  });

  it.each([
    { protocol: 2, id: 1, result },
    { protocol: 1, id: 999, result },
    { protocol: 1, id: 1, result, error: { code: 'bad', message: 'bad' } },
  ])('fails the process on invalid response envelopes %j', async response => {
    const { client, child } = fixture(() => response);
    await expect(client.classifyFiles('/project', [source])).rejects.toBeInstanceOf(NativeFaultError);
    expect(child.kill).toHaveBeenCalledOnce();
  });

  it('kills an unresponsive process and rejects all pending requests', async () => {
    vi.useFakeTimers();
    const { client, child, spawnProcess } = fixture(() => undefined, { requestTimeoutMs: 30 });
    const first = expect(client.classifyFiles('/project', [source])).rejects.toThrow('timed out');
    const second = expect(client.classifyFiles('/project', [source])).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(31);
    await Promise.all([first, second]);
    expect(child.kill).toHaveBeenCalledOnce();
    await expect(client.classifyFiles('/project', [source])).rejects.toThrow('timed out');
    expect(spawnProcess).toHaveBeenCalledOnce();
  });

  it('settles startup and in-flight requests on disposal without restarting', async () => {
    const { client, child, spawnProcess } = fixture(() => undefined);
    const pending = client.classifyFiles('/project', [source]);
    const rejected = expect(pending).rejects.toBeInstanceOf(AnalysisDisposedError);
    await flush();
    client.dispose();
    await rejected;
    await expect(client.parseResources([])).rejects.toBeInstanceOf(AnalysisDisposedError);
    expect(child.kill).toHaveBeenCalledOnce();
    expect(spawnProcess).toHaveBeenCalledOnce();
  });

  it('settles a handshake that never responds when disposed', async () => {
    const fake = fakeProcess(() => undefined);
    const client = new NativeAnalysisClient({ extensionPath: '/extension', spawnProcess: fake.spawnProcess });
    clients.push(client);
    const pending = expect(client.classifyFiles('/project', [source])).rejects.toBeInstanceOf(AnalysisDisposedError);
    client.dispose();
    await pending;
    expect(fake.requests.map(request => request.method)).toEqual(['hello']);
    expect(fake.child.kill).toHaveBeenCalledOnce();
  });

  it('rejects pending requests when the native process exits', async () => {
    const { client, child } = fixture(() => undefined);
    const rejected = expect(client.classifyFiles('/project', [source])).rejects.toThrow('exited');
    await flush();
    child.emit('exit', 1, null);
    await rejected;
  });

  it('rejects malformed UTF-8 instead of silently replacing resource names', async () => {
    const { client, child, requests } = fixture(() => undefined);
    const rejected = expect(client.classifyFiles('/project', [source])).rejects.toThrow('UTF-8');
    await flush();
    child.stdout.write(Buffer.concat([
      Buffer.from(`{"protocol":1,"id":${requests.at(-1).id},"result":{"files":[],"extra":"`),
      Buffer.from([0xff]), Buffer.from('"}}\n'),
    ]));
    await rejected;
    expect(child.kill).toHaveBeenCalledOnce();
  });

  it('rejects oversized output even when no newline arrives', async () => {
    const { client, child } = fixture(() => undefined, { maxFrameBytes: 512 });
    const rejected = expect(client.classifyFiles('/project', [source])).rejects.toThrow('frame limit');
    await flush();
    child.stdout.write('x'.repeat(513));
    await rejected;
    expect(child.kill).toHaveBeenCalledOnce();
  });

  it('treats incompatible handshakes and process startup errors as terminal faults', async () => {
    const fake = fakeProcess(() => ({ result: { ...hello, capabilities: [] } }));
    const client = new NativeAnalysisClient({ extensionPath: '/extension', spawnProcess: fake.spawnProcess });
    clients.push(client);
    await expect(client.classifyFiles('/project', [source])).rejects.toThrow('handshake');
    await expect(client.classifyFiles('/project', [source])).rejects.toThrow('handshake');
    expect(fake.spawnProcess).toHaveBeenCalledOnce();

    const startup = fixture(() => undefined);
    const rejected = expect(startup.client.classifyFiles('/project', [source])).rejects.toThrow('Unable to start');
    startup.child.emit('error', new Error('ENOENT'));
    await rejected;
  });
});
