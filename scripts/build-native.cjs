const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const targets = {
  'aarch64-apple-darwin': 'darwin-arm64',
  'x86_64-apple-darwin': 'darwin-x64',
  'x86_64-pc-windows-msvc': 'win32-x64',
  'aarch64-pc-windows-msvc': 'win32-arm64',
  'x86_64-unknown-linux-gnu': 'linux-x64',
  'aarch64-unknown-linux-gnu': 'linux-arm64',
};

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} exited with ${result.status ?? result.signal}`);
  return result;
}

try {
  const requestedTarget = process.argv[2];
  const host = run('rustc', ['-vV'], { stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8' })
    .stdout.match(/^host: (.+)$/m)?.[1];
  const target = requestedTarget ?? host;
  const platform = targets[target];
  if (!platform) throw new Error(`Unsupported native packaging target: ${target}`);

  const targetDirectory = path.join(root, 'native', 'target');
  run('cargo', ['build', '--release', '--locked', '--target', target,
    '--manifest-path', path.join(root, 'native', 'harmony-core', 'Cargo.toml')], {
    env: { ...process.env, CARGO_TARGET_DIR: targetDirectory },
  });
  const name = platform.startsWith('win32-') ? 'harmony-core.exe' : 'harmony-core';
  const destination = path.join(root, 'dist', 'native', platform, name);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.copyFileSync(path.join(targetDirectory, target, 'release', name), destination);
  if (!platform.startsWith('win32-')) fs.chmodSync(destination, 0o755);

  // The runtime resolves the extension host's platform; never relabel a cross-built binary.
  console.log(`Native core built for ${target}: ${path.relative(root, destination)}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
