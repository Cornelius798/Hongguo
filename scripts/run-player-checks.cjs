// run-player-checks.cjs — 汇总跑全部 check-player-*.cjs（Phase 5 新建）。
// 用法：node scripts/run-player-checks.cjs [--list]
// 每个脚本独立子进程跑（互不污染）；汇总 exit code：任一失败则 exit 1。
// 注意：这些脚本是针对 3.0.2 Player 的 harness（esbuild + vm 挂载），
// 沙盒里跑的是逻辑检查，不是真机播放。
'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const dir = __dirname;
const files = fs.readdirSync(dir)
  .filter((name) => /^check-player-.*\.cjs$/.test(name))
  .sort();

if (process.argv.includes('--list')) {
  for (const file of files) console.log(file);
  process.exit(0);
}

let passed = 0;
let failed = 0;
const failures = [];

for (const file of files) {
  const result = spawnSync(process.execPath, [path.join(dir, file)], {
    encoding: 'utf8',
    timeout: 120000,
    env: { ...process.env, FORCE_COLOR: '0' },
  });
  const ok = result.status === 0;
  if (ok) {
    passed++;
    console.log(`PASS ${file}`);
  } else {
    failed++;
    failures.push(file);
    console.log(`FAIL ${file} (exit ${result.status})`);
    const tail = String(result.stderr || result.stdout || '').trim().split('\n').slice(-8).join('\n');
    if (tail) console.log(tail.split('\n').map((line) => `     ${line}`).join('\n'));
  }
}

console.log(`\ncheck-player: ${passed} passed / ${failed} failed / ${files.length} total`);
if (failures.length) console.log(`failed: ${failures.join(', ')}`);
process.exit(failed ? 1 : 0);
