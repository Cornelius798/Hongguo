// transcode-file-input.test.cjs — 转码输入选择（1.0.3 检测修复配套）。
// 本地整集文件优先直读（不取流、不建流式计划），无 spadeA 的源也能转；
// 没文件时才走原来的取流 + 流式计划。只测输入选择，不跑 FFmpeg。
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const transcode = require('../adapter/transcode');
const service = require('../core/service');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-transcode-input-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function stubPrepare(t, result) {
  const calls = [];
  const orig = service.call;
  service.call = async (...args) => {
    calls.push(args);
    if (args[0] === 'playback.prepare') return result;
    throw new Error(`unexpected service call: ${args[0]}`);
  };
  t.after(() => { service.call = orig; });
  return calls;
}

test('有本地整集文件时不取流，直接用文件做转码输入', async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'ep1.mp4');
  fs.writeFileSync(file, Buffer.alloc(2048, 0));
  const calls = stubPrepare(t, { ok: false, error: 'must not be called' });
  const input = await transcode.resolveTranscodeInput({
    filePath: file, vid: '123', seriesId: 'A', quality: 'auto',
  });
  assert.equal(calls.length, 0, 'file input must not call playback.prepare');
  assert.equal(input.planKey, null);
  assert.equal(input.totalBytes, 2048);
  assert.ok(input.url.startsWith('file://'), `input url must be a file URL, got ${input.url}`);
  assert.ok(input.url.endsWith('ep1.mp4'));
  await input.close();
});

test('没本地文件时走流式计划；取流失败报 NO_COMPATIBLE_SOURCE', async (t) => {
  const calls = stubPrepare(t, { ok: false, error: '取流失败' });
  await assert.rejects(
    transcode.resolveTranscodeInput({ filePath: '', vid: '123', seriesId: 'A', quality: 'auto' }),
    (e) => e.code === 'NO_COMPATIBLE_SOURCE',
  );
  assert.equal(calls.length, 1, 'streaming input must call playback.prepare once');
  assert.deepEqual(calls[0], ['playback.prepare', { vid: '123', seriesId: 'A', quality: 'auto' }]);
});

test('本地文件不存在时回落到流式路径（不静默失败）', async (t) => {
  const dir = tempDir(t);
  const calls = stubPrepare(t, { ok: false, error: '取流失败' });
  await assert.rejects(
    transcode.resolveTranscodeInput({
      filePath: path.join(dir, 'missing.mp4'), vid: '123', seriesId: 'A', quality: 'auto',
    }),
    (e) => e.code === 'NO_COMPATIBLE_SOURCE',
  );
  assert.equal(calls.length, 1, 'missing file must fall through to playback.prepare');
});

test('transcodeForPlayback 把 filePath 透传给输入选择', async (t) => {
  // 沙盒里没有 FFmpeg：有文件输入时应走到“缺 FFmpeg”而不是“取流失败”，
  // 且 prepare 一次也不调（证明 filePath 没在半路丢掉）。
  const dir = tempDir(t);
  transcode.configure({ userDataDir: dir });
  const file = path.join(dir, 'ep1.mp4');
  fs.writeFileSync(file, Buffer.alloc(2048, 0));
  const calls = stubPrepare(t, { ok: false, error: 'must not be called' });
  const result = await transcode.transcodeForPlayback({
    seriesId: 'A', vidIndex: 1, vid: '123', quality: 'auto', filePath: file,
  });
  assert.equal(result.success, false);
  assert.equal(result.code, 'LOCAL_MEDIA_TOOL_ERROR');
  assert.equal(calls.length, 0, 'file input must skip playback.prepare entirely');
});
