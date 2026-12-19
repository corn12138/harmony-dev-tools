#!/usr/bin/env node
// Guards the shipped bundles against silent growth (e.g. a new import pulling a
// whole library into extension.js). Run after `pnpm build:prod`; sizes of an
// unminified dev build are meaningless here.
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const KB = 1024;

// About 25% above the 0.9.0 production build. extension.js loads synchronously on
// activation, so it gets the tightest limit; worker.js is mostly the bundled
// TypeScript compiler and jumps when that dependency is upgraded.
const BUDGETS = {
  'dist/extension.js': 512 * KB,
  'dist/upgrade/worker.js': 4608 * KB,
  'dist/native': 1024 * KB,
};

function sizeOf(target) {
  const stat = fs.statSync(target);
  if (!stat.isDirectory()) return stat.size;
  return fs.readdirSync(target).reduce((sum, name) => sum + sizeOf(path.join(target, name)), 0);
}

let failed = false;
for (const [rel, budget] of Object.entries(BUDGETS)) {
  const target = path.join(root, rel);
  if (!fs.existsSync(target)) {
    console.error(`✗ ${rel}: missing — run pnpm build:prod first`);
    failed = true;
    continue;
  }
  const size = sizeOf(target);
  const ok = size <= budget;
  if (!ok) failed = true;
  const pct = Math.round((size / budget) * 100);
  console.log(`${ok ? '✓' : '✗'} ${rel}: ${(size / KB).toFixed(0)} KB / ${(budget / KB).toFixed(0)} KB (${pct}%)`);
}

process.exit(failed ? 1 : 0);
