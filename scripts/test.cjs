// test.cjs — Phase 0 测试基线：跑 src/core 下已复制模块自带的 *.test.cjs。
// 只跑单元测试，不跑平台检查（Windows 安装器/媒体夹具等不在 Phase 0 范围）。
// 每个文件单独 node --test 跑一遍，汇总通过/失败数；单个失败不中断其余文件。
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const coreDir = path.join(root, 'src', 'core');

const tests = fs.readdirSync(coreDir)
  .filter((name) => name.endsWith('.test.cjs'))
  .sort()
  .map((name) => path.join('src', 'core', name));

let passed = 0;
let failed = 0;
const failedNames = [];

for (const file of tests) {
  const result = spawnSync(process.execPath, ['--test', file], { cwd: root, stdio: 'inherit' });
  if (result.status === 0) {
    passed++;
  } else {
    failed++;
    failedNames.push(file);
    console.error(`FAIL ${file} (exit ${result.status})`);
  }
}

console.log(`\nnpm test: ${passed} passed, ${failed} failed, ${tests.length} test files`);
if (failedNames.length) {
  console.log('failed files:');
  for (const name of failedNames) console.log(`  - ${name}`);
  process.exitCode = 1;
}
