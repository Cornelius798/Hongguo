'use strict';
/**
 * download-resume 的测试（Phase 4，2-4 收尾）。
 * 纯函数 + fs，不碰 Electron、不联网，全部用 os.tmpdir() 下的临时目录。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  resumePathFor,
  readResumeState,
  parseResumeContentRange,
  preserveResumeFile,
  recoverOrphanResume,
  discardResumeFile,
} = require('./download-resume');

function tmpdir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dz-resume-test-'));
}

test('续传路径：同一集同一清晰度稳定，换清晰度就换文件', () => {
  const dir = tmpdir();
  const a = resumePathFor(dir, '123', 5, '1080p');
  const b = resumePathFor(dir, '123', 5, '1080p');
  const c = resumePathFor(dir, '123', 5, '720p');
  const d = resumePathFor(dir, '123', 6, '1080p');
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.notEqual(a, d);
  assert.ok(a.startsWith(path.join(dir, 'download-resume')));
  assert.ok(a.endsWith('.part'));
});

test('readResumeState：文件大小与记录一致且 < total 时可续传', () => {
  const dir = tmpdir();
  const resumePath = path.join(dir, 'x.part');
  fs.writeFileSync(resumePath, Buffer.alloc(1000));
  assert.deepEqual(
    readResumeState({ resumePath, downloadedBytes: 1000, totalBytes: 5000 }),
    { offset: 1000, total: 5000 },
  );
  // recorded 为 0（没上报过）时以文件大小为准，仍可续传
  assert.deepEqual(
    readResumeState({ resumePath, downloadedBytes: 0, totalBytes: 5000 }),
    { offset: 1000, total: 5000 },
  );
});

test('readResumeState：不可续传的情况一律返回 null', () => {
  const dir = tmpdir();
  const resumePath = path.join(dir, 'x.part');
  fs.writeFileSync(resumePath, Buffer.alloc(1000));
  // 文件不存在
  assert.equal(readResumeState({ resumePath: path.join(dir, 'nope.part'), downloadedBytes: 0, totalBytes: 5000 }), null);
  // total 未知（重试新建的 store 任务还没 total）→ 仍可续传，total 由 content-range 再确认
  assert.deepEqual(
    readResumeState({ resumePath, downloadedBytes: 1000, totalBytes: 0 }),
    { offset: 1000, total: 0 },
  );
  // 文件已完整（文件大小 >= total）→ 不可续传
  const full = path.join(dir, 'full.part');
  fs.writeFileSync(full, Buffer.alloc(5000));
  assert.equal(readResumeState({ resumePath: full, downloadedBytes: 5000, totalBytes: 5000 }), null);
  // recorded 已满但文件不完整（尾巴未落盘就失败了）→ 以文件为准，仍可续传
  assert.deepEqual(
    readResumeState({ resumePath, downloadedBytes: 5000, totalBytes: 5000 }),
    { offset: 1000, total: 5000 },
  );
  // 文件比记录还大（不可能：文件里的字节比收到过的还多）→ 不可信
  assert.equal(readResumeState({ resumePath, downloadedBytes: 999, totalBytes: 5000 }), null);
  // 文件比记录小（失败时 writer 未落盘的字节丢了）→ 以文件为准，仍可续传
  assert.deepEqual(
    readResumeState({ resumePath, downloadedBytes: 1200, totalBytes: 5000 }),
    { offset: 1000, total: 5000 },
  );
  // 空文件
  const empty = path.join(dir, 'empty.part');
  fs.writeFileSync(empty, Buffer.alloc(0));
  assert.equal(readResumeState({ resumePath: empty, downloadedBytes: 0, totalBytes: 5000 }), null);
});

test('parseResumeContentRange：起点/total 有一个对不上就返回 null', () => {
  assert.equal(parseResumeContentRange('bytes 1000-4999/5000', 1000, 5000), 5000);
  // total 未知（expectedTotal=0）时只校验起点，取服务器给的 total
  assert.equal(parseResumeContentRange('bytes 1000-4999/5000', 1000, 0), 5000);
  assert.equal(parseResumeContentRange('bytes 0-4999/5000', 1000, 5000), null);
  assert.equal(parseResumeContentRange('bytes 1000-4999/4999', 1000, 5000), null);
  // total <= offset：没有可续传的余量
  assert.equal(parseResumeContentRange('bytes 1000-1000/1000', 1000, 0), null);
  // end 越界 / 倒置也返回 null
  assert.equal(parseResumeContentRange('bytes 1000-5000/5000', 1000, 5000), null);
  assert.equal(parseResumeContentRange('bytes 1000-999/5000', 1000, 5000), null);
  assert.equal(parseResumeContentRange('bytes 1000-4999/*', 1000, 5000), null);
  assert.equal(parseResumeContentRange(null, 1000, 5000), null);
  assert.equal(parseResumeContentRange('garbage', 1000, 5000), null);
});

test('preserveResumeFile：保留现场（内容一致），成功后可丢弃', () => {
  const dir = tmpdir();
  const tmpPath = path.join(dir, 'input.enc.tmp');
  const data = Buffer.from('partial-encrypted-bytes-0123456789');
  fs.writeFileSync(tmpPath, data);
  const resumePath = path.join(dir, 'download-resume', 'abc.part');
  assert.equal(preserveResumeFile(tmpPath, resumePath), true);
  assert.deepEqual(fs.readFileSync(resumePath), data);
  // 再保留一次（覆盖旧的）也正常
  fs.writeFileSync(tmpPath, Buffer.concat([data, Buffer.from('more')]));
  assert.equal(preserveResumeFile(tmpPath, resumePath), true);
  assert.equal(fs.readFileSync(resumePath).length, data.length + 4);
  assert.equal(discardResumeFile(resumePath), true);
  assert.equal(fs.existsSync(resumePath), false);
  // 丢弃不存在的文件返回 false，不抛错
  assert.equal(discardResumeFile(resumePath), false);
});

test('preserveResumeFile：空文件/不存在的文件不保留', () => {
  const dir = tmpdir();
  const empty = path.join(dir, 'empty.tmp');
  fs.writeFileSync(empty, Buffer.alloc(0));
  assert.equal(preserveResumeFile(empty, path.join(dir, 'r.part')), false);
  assert.equal(preserveResumeFile(path.join(dir, 'nope.tmp'), path.join(dir, 'r.part')), false);
  assert.equal(preserveResumeFile(null, path.join(dir, 'r.part')), false);
});

test('recoverOrphanResume：取最近一个已验证的孤儿文件续传', () => {
  const dir = tmpdir();
  const oldPath = path.join(dir, 'old-input.enc.tmp');
  const newPath = path.join(dir, 'new-input.enc.tmp');
  fs.writeFileSync(oldPath, Buffer.alloc(500, 0xaa));
  fs.writeFileSync(newPath, Buffer.alloc(1000, 0xbb));
  const resumePath = path.join(dir, 'download-resume', 'abc.part');
  // candidates 按从新到旧排列，取第一个 size > 0 的（最新的）
  const state = recoverOrphanResume({
    candidates: [{ path: newPath, size: 1000 }, { path: oldPath, size: 500 }],
    resumePath, totalBytes: 5000,
  });
  assert.deepEqual(state, { offset: 1000, total: 5000 });
  assert.equal(fs.readFileSync(resumePath).length, 1000);
  assert.equal(fs.readFileSync(resumePath)[0], 0xbb);
});

test('recoverOrphanResume：跳过空文件/不存在的文件，取下一个', () => {
  const dir = tmpdir();
  const goodPath = path.join(dir, 'good-input.enc.tmp');
  fs.writeFileSync(goodPath, Buffer.alloc(800, 0xcc));
  const resumePath = path.join(dir, 'download-resume', 'abc.part');
  const state = recoverOrphanResume({
    candidates: [
      { path: path.join(dir, 'missing.tmp'), size: 1000 },
      { path: path.join(dir, 'empty.tmp'), size: 0 },
      { path: goodPath, size: 800 },
    ],
    resumePath, totalBytes: 5000,
  });
  assert.deepEqual(state, { offset: 800, total: 5000 });
  assert.equal(fs.existsSync(resumePath), true);
});

test('recoverOrphanResume：没有可用候选时返回 null，不建 .part', () => {
  const dir = tmpdir();
  const resumePath = path.join(dir, 'download-resume', 'abc.part');
  assert.equal(recoverOrphanResume({ candidates: [], resumePath, totalBytes: 5000 }), null);
  assert.equal(recoverOrphanResume({ candidates: null, resumePath, totalBytes: 5000 }), null);
  assert.equal(fs.existsSync(resumePath), false);
});

test('recoverOrphanResume：total 校验不变——已完整时返回 null', () => {
  const dir = tmpdir();
  const orphanPath = path.join(dir, 'input.enc.tmp');
  fs.writeFileSync(orphanPath, Buffer.alloc(5000, 0xdd));
  const resumePath = path.join(dir, 'download-resume', 'abc.part');
  // size >= total：不可续传（与 readResumeState 一致）
  assert.equal(recoverOrphanResume({
    candidates: [{ path: orphanPath, size: 5000 }],
    resumePath, totalBytes: 5000,
  }), null);
  // total 未知（0）：仍可续传，total 由 content-range 再确认
  assert.deepEqual(recoverOrphanResume({
    candidates: [{ path: orphanPath, size: 5000 }],
    resumePath, totalBytes: 0,
  }), { offset: 5000, total: 0 });
});
