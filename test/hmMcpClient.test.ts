import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { HmMcpClient, HM_MCP_OWNER } from '../src/device/hmos/mcpClient';

type Handler = (msg: { id?: number; method: string; params?: any }) => unknown;

function fakeServer(handler: Handler) {
  const spawned: { env: NodeJS.ProcessEnv; child: any }[] = [];
  const spawnProcess = (_exe: string, env: NodeJS.ProcessEnv) => {
    const child: any = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.exitCode = null;
    child.kill = () => { child.exitCode = 1; child.emit('exit', 1); };
    let buf = '';
    child.stdin.on('data', (d: Buffer) => {
      buf += d.toString();
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const msg = JSON.parse(buf.slice(0, i));
        buf = buf.slice(i + 1);
        if (msg.id === undefined) continue;
        const result = handler(msg);
        if (result === 'crash') { child.exitCode = 1; child.emit('exit', 1); return; }
        if (result === 'hang') continue;
        child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n`);
      }
    });
    spawned.push({ env, child });
    return child as ChildProcessWithoutNullStreams;
  };
  return { spawned, spawnProcess };
}

const ok = (method: string, params: any) => {
  if (method === 'initialize') return { protocolVersion: '2025-06-18' };
  if (method === 'tools/list') return { tools: [{ name: 'hm_status' }] };
  return { content: [{ type: 'text', text: `ran ${params.name}` }], structuredContent: { n: params.name }, isError: false };
};

describe('HmMcpClient', () => {
  it('initializes once, passes owner and target, and maps tool results', async () => {
    const server = fakeServer((m) => ok(m.method, m.params));
    const client = new HmMcpClient({ executable: 'hm-mcp', target: 'SN1', spawnProcess: server.spawnProcess });
    await expect(client.listTools()).resolves.toEqual([{ name: 'hm_status' }]);
    const result = await client.callTool('hm_status');
    expect(result).toMatchObject({ text: 'ran hm_status', structured: { n: 'hm_status' }, isError: false });
    expect(server.spawned).toHaveLength(1);
    expect(server.spawned[0].env).toMatchObject({ HMOS_OWNER: HM_MCP_OWNER, HMOS_TARGET: 'SN1' });
    client.dispose();
  });

  it('sends one request at a time because the server is single-threaded', async () => {
    let active = 0; let peak = 0;
    const pending: (() => void)[] = [];
    const server = fakeServer((m) => {
      if (m.method === 'initialize') return ok(m.method, m.params);
      active++; peak = Math.max(peak, active);
      pending.push(() => { active--; server.spawned[0].child.stdout.write(`${JSON.stringify({ id: m.id, result: ok(m.method, m.params) })}\n`); });
      return 'hang';
    });
    const client = new HmMcpClient({ executable: 'x', spawnProcess: server.spawnProcess });
    const calls = [client.callTool('a'), client.callTool('b'), client.callTool('c')];
    for (let i = 0; i < 3; i++) {
      await new Promise((r) => setTimeout(r, 5));
      pending.shift()?.();
    }
    const results = await Promise.all(calls);
    expect(results.map((r) => r.text)).toEqual(['ran a', 'ran b', 'ran c']);
    expect(peak).toBe(1);
    client.dispose();
  });

  it('times out a stuck call, restarts the server, and keeps serving the queue', async () => {
    const server = fakeServer((m) => (m.params?.name === 'stuck' ? 'hang' : ok(m.method, m.params)));
    const client = new HmMcpClient({ executable: 'x', defaultTimeoutMs: 30, spawnProcess: server.spawnProcess });
    const stuck = client.callTool('stuck');
    const next = client.callTool('next');
    await expect(stuck).rejects.toThrow(/timed out/);
    await expect(next).resolves.toMatchObject({ text: 'ran next' });
    expect(server.spawned).toHaveLength(2);
    client.dispose();
  });

  it('rejects the in-flight call on crash and consults the restart policy', async () => {
    const server = fakeServer((m) => (m.params?.name === 'boom' ? 'crash' : ok(m.method, m.params)));
    const seen: number[][] = [];
    const client = new HmMcpClient({
      executable: 'x', spawnProcess: server.spawnProcess,
      shouldRestart: (times) => { seen.push([...times]); return times.length < 2; },
    });
    await expect(client.callTool('boom')).rejects.toThrow(/exited/);
    await expect(client.callTool('after')).resolves.toMatchObject({ text: 'ran after' });
    await expect(client.callTool('boom')).rejects.toThrow(/exited/);
    await expect(client.callTool('after')).rejects.toThrow(/keeps exiting/);
    expect(seen.map((t) => t.length)).toEqual([1, 2]);
    client.dispose();
  });

  it('cancelling a waiting call leaves the running one alone', async () => {
    let finish!: () => void;
    const server = fakeServer((m) => {
      if (m.params?.name !== 'deploy') return ok(m.method, m.params);
      finish = () => server.spawned[0].child.stdout.write(`${JSON.stringify({ id: m.id, result: ok(m.method, m.params) })}\n`);
      return 'hang';
    });
    const client = new HmMcpClient({ executable: 'x', spawnProcess: server.spawnProcess });
    const deploy = client.callTool('deploy');
    const abort = new AbortController();
    const waiting = client.callTool('hm_elements', {}, abort.signal);
    await new Promise((r) => setTimeout(r, 5));
    abort.abort();
    await expect(waiting).rejects.toThrow(/cancelled/);
    finish();
    await expect(deploy).resolves.toMatchObject({ text: 'ran deploy' });
    expect(server.spawned).toHaveLength(1);
    client.dispose();
  });

  it('cancelling the running call restarts the server and serves the queue', async () => {
    const server = fakeServer((m) => (m.params?.name === 'deploy' ? 'hang' : ok(m.method, m.params)));
    const client = new HmMcpClient({ executable: 'x', spawnProcess: server.spawnProcess });
    const abort = new AbortController();
    const deploy = client.callTool('deploy', {}, abort.signal);
    const next = client.callTool('next');
    await new Promise((r) => setTimeout(r, 5));
    abort.abort();
    await expect(deploy).rejects.toThrow(/cancelled/);
    await expect(next).resolves.toMatchObject({ text: 'ran next' });
    expect(server.spawned).toHaveLength(2);
    client.dispose();
  });
});
