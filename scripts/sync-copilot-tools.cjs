#!/usr/bin/env node
// Regenerates contributes.languageModelTools from a real hm-mcp's tools/list.
// VS Code only shows Copilot tools declared statically in package.json, so the
// manifest has to be refreshed whenever the pinned HarmonyOS-use release changes.
//
//   node scripts/sync-copilot-tools.cjs [path/to/hm-mcp]
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

// The extension owns the device lease and the user's screen share; an agent
// releasing either would pull the phone out from under the person watching.
const EXCLUDED = new Set(['hm_release', 'hm_mirror']);

// The agent rarely knows the project path or bundle name, so the proxy fills
// them from the open workspace (see src/device/hmos/agentTools.ts).
const OVERRIDES = {
  hm_dev_deploy: (tool) => ({
    ...tool,
    description: `${tool.description}。省略 project/bundle 时使用当前打开的 HarmonyOS 工程；构建报错和崩溃栈会同时写进 VS Code 问题面板。`,
    inputSchema: { ...tool.inputSchema, required: [] },
  }),
};

function resolveExecutable() {
  if (process.argv[2]) return process.argv[2];
  const candidates = [path.join(os.homedir(), '.local', 'bin', 'hm-mcp'), path.join(os.homedir(), '.cargo', 'bin', 'hm-mcp')];
  return candidates.find((p) => fs.existsSync(p)) ?? 'hm-mcp';
}

function listTools(executable) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [], { env: { ...process.env, HMOS_OWNER: 'manifest-sync' }, stdio: ['pipe', 'pipe', 'ignore'] });
    let buffer = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('hm-mcp did not answer tools/list within 10 s')); }, 10_000);
    child.on('error', reject);
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      for (const line of buffer.split('\n').slice(0, -1)) {
        const message = JSON.parse(line);
        if (message.id === 2) {
          clearTimeout(timer);
          child.stdin.end();
          resolve(message.result.tools);
        }
      }
      buffer = buffer.slice(buffer.lastIndexOf('\n') + 1);
    });
    const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'manifest-sync', version: '0' } } });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  });
}

function toContribution(tool) {
  const shaped = OVERRIDES[tool.name] ? OVERRIDES[tool.name](tool) : tool;
  return {
    name: `harmony_${shaped.name}`,
    toolReferenceName: shaped.name,
    displayName: `HarmonyOS 真机 · ${shaped.name.replace(/^hm_/, '')}`,
    userDescription: shaped.description.split(/[。.]/)[0],
    modelDescription: shaped.description,
    inputSchema: shaped.inputSchema,
    canBeReferencedInPrompt: true,
    icon: '$(device-mobile)',
    tags: ['harmonyos', 'device'],
    when: 'isWorkspaceTrusted',
  };
}

(async () => {
  const tools = await listTools(resolveExecutable());
  const pkgPath = path.join(__dirname, '..', 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  pkg.contributes.languageModelTools = tools.filter((t) => !EXCLUDED.has(t.name)).map(toContribution);
  fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
  console.log(`languageModelTools: ${pkg.contributes.languageModelTools.length} tools written`);
})().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
