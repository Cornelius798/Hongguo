// 编解码不足提示卡片（1-4）：播放页的 NO_COMPATIBLE_SOURCE 先自动走 H.265→H.264
// 转码兜底（1.0.3：扩展没装上时不能卡在“只有 HEVC 片源”不动）；转码失败才
// 落到专用卡片（不走下载兜底——确定性失败，下回来还是同一份 HEVC）；
// 软解按钮先上报新能力再重取；卡片上有手动“转码后播放”。
// 1.0.3 检测修复：流式计划建不起来（缺 spadeA）是 STREAM_NOT_READY，不是编解码
// 失败——不再谎报“只有 HEVC 片源”，改走通用恢复（下载整集后本地播）；
// 渲染层编解码探测在启动时上报一次（之前只在切软解时才上报）。
const assert = require('node:assert/strict');
const { mount } = require('./check-player-resume.cjs');

const CODEC_ERROR = '本集没有 H.264 片源，装 HEVC 扩展或换一集';

async function main() {
  let failures = 0;
  const test = async (name, fn) => {
    if (process.argv[2] && !name.includes(process.argv[2])) return;
    try { await fn(); console.log(`PASS ${name}`); }
    catch (e) { failures++; console.error(`FAIL ${name}: ${e.stack}`); }
  };

  await test('codec failure auto-transcodes instead of parking on the card', async () => {
    const downloads = [];
    const ui = mount({
      prepare: async () => ({ success: false, error: CODEC_ERROR, code: 'NO_COMPATIBLE_SOURCE' }),
      props: { target: { seriesId: 'A', vidIndex: 1, ts: 1 } },
      apiOverrides: {
        downloadSingleEpisode: async (...args) => { downloads.push(args); return { success: true }; },
      },
    });
    await ui.flush();
    await ui.flush();
    await ui.flush();
    assert.equal(ui.transcodes.length, 1, 'HEVC-only episode must attempt the transcode fallback');
    assert.equal(ui.text().includes('本集只有 HEVC 片源'), false, 'card clears once transcode succeeds');
    assert.equal(ui.prepares.length, 1, 'quality fallback stops after the first codec failure');
    assert.equal(downloads.length, 0, 'no download fallback for a deterministic codec failure');
    ui.unmount();
  });

  await test('transcode failure falls back to the codec card with a manual transcode button', async () => {
    const downloads = [];
    const ui = mount({
      prepare: async () => ({ success: false, error: CODEC_ERROR, code: 'NO_COMPATIBLE_SOURCE' }),
      transcode: async () => ({ success: false, error: '转码失败' }),
      props: { target: { seriesId: 'A', vidIndex: 1, ts: 1 } },
      apiOverrides: {
        downloadSingleEpisode: async (...args) => { downloads.push(args); return { success: true }; },
      },
    });
    await ui.flush();
    await ui.flush();
    await ui.flush();
    assert.ok(ui.text().includes('本集只有 HEVC 片源'), 'codec title renders after failed transcode');
    assert.ok(ui.button('开启软解并播放'), 'soft-decode button renders');
    assert.ok(ui.button('安装 HEVC 扩展'), 'HEVC extension button renders');
    assert.ok(ui.button('转码后播放'), 'manual transcode button renders on the codec card');
    assert.equal(ui.button('重试本集'), undefined, 'generic retry must not show on the codec card');
    assert.equal(ui.prepares.length, 2, 'at most one reconnect after the failed transcode, then park');
    assert.equal(ui.transcodes.length, 1, 'auto-transcode runs once per media version');
    assert.equal(downloads.length, 0, 'no download fallback for a deterministic codec failure');
    await ui.button('转码后播放').props.onClick();
    await ui.flush();
    await ui.flush();
    assert.equal(ui.transcodes.length, 2, 'manual transcode button retries the transcode');
    ui.unmount();
  });

  await test('soft-decode button reports the new capability before re-fetching', async () => {
    const order = [];
    const capabilityReports = [];
    const storage = new Map();
    const ui = mount({
      storage,
      prepare: async () => { order.push('prepare'); return { success: false, error: CODEC_ERROR, code: 'NO_COMPATIBLE_SOURCE' }; },
      transcode: async () => ({ success: false, error: '转码失败' }),
      props: { target: { seriesId: 'A', vidIndex: 1, ts: 1 } },
      apiOverrides: {
        setCodecCapability: async report => { order.push('capability'); capabilityReports.push(report); return { success: true }; },
      },
    });
    await ui.flush();
    await ui.flush();
    await ui.flush();
    assert.ok(ui.button('开启软解并播放'), 'codec card renders before clicking');
    await ui.button('开启软解并播放').props.onClick();
    await ui.flush();
    assert.ok(capabilityReports.length >= 1, 'capability reported');
    assert.equal(capabilityReports[capabilityReports.length - 1].softwareDecode, true, 'reports software decode on');
    assert.ok(order.indexOf('capability') < order.lastIndexOf('prepare'),
      `capability must be reported before the re-fetch (order: ${order.join(',')})`);
    assert.equal(ui.prepares.length, 3, 'auto-transcode reconnect + soft-decode retry re-fetch the stream');
    assert.equal(storage.get('hongguo:software-decode'), 'true', 'software decode persisted');
    ui.unmount();
  });

  await test('a non-codec failure still shows the generic card', async () => {
    const ui = mount({
      prepare: async () => ({ success: false, error: '网络连接失败，请稍后重试', code: 'NETWORK_ERROR' }),
      props: { target: { seriesId: 'A', vidIndex: 1, ts: 1 } },
      apiOverrides: {
        downloadSingleEpisode: async () => ({ success: false, error: 'x' }),
      },
    });
    await ui.flush();
    await ui.flush();
    assert.ok(ui.button('重试本集'), 'generic retry button renders');
    assert.equal(ui.text().includes('本集只有 HEVC 片源'), false, 'no codec card for a network failure');
    ui.unmount();
  });

  await test('streaming plan failure is not a codec failure: download fallback, no codec card', async () => {
    const downloads = [];
    const ui = mount({
      prepare: async () => ({ success: false, error: '本集不支持在线流式播放，将尝试下载后播放', code: 'STREAM_NOT_READY' }),
      props: { target: { seriesId: 'A', vidIndex: 1, ts: 1 } },
      apiOverrides: {
        downloadSingleEpisode: async (...args) => { downloads.push(args); return { success: true }; },
      },
    });
    await ui.flush();
    await ui.flush();
    await ui.flush();
    assert.equal(ui.text().includes('本集只有 HEVC 片源'), false, 'plan failure must not show the HEVC codec card');
    assert.equal(ui.transcodes.length, 0, 'no auto-transcode for a streaming-plan failure');
    assert.equal(ui.prepares.length, 1, 'plan failure stops the quality loop after the first attempt');
    assert.equal(downloads.length, 1, 'plan failure falls back to downloading the episode for local playback');
    ui.unmount();
  });

  await test('player reports the real codec capability once at startup', async () => {
    const reports = [];
    const ui = mount({
      props: { target: { seriesId: 'A', vidIndex: 1, ts: 1 } },
      apiOverrides: {
        setCodecCapability: async report => { reports.push(report); return { success: true }; },
      },
    });
    await ui.flush();
    assert.ok(reports.length >= 1, 'startup codec probe must report to the main process');
    assert.equal(reports[0].softwareDecode, false, 'no software decode enabled by default');
    ui.unmount();
  });

  if (failures) { console.error(`${failures} codec error check(s) failed`); process.exitCode = 1; }
  else console.log('6/6 codec error checks passed');
}

if (require.main === module) main();
