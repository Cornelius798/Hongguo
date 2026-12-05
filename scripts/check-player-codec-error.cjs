// 编解码不足提示卡片（1-4）：播放页的 NO_COMPATIBLE_SOURCE 走专用卡片而不是通用报错，
// 且不走下载兜底（确定性失败，下回来还是同一份 HEVC）；软解按钮先上报新能力再重取。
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

  await test('codec failure shows the polished card and skips the download fallback', async () => {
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
    assert.ok(ui.text().includes('本集只有 HEVC 片源'), 'codec title renders');
    assert.ok(ui.text().includes('开启软解码即可播放'), 'codec body explains the fix');
    assert.ok(ui.button('开启软解并播放'), 'soft-decode button renders');
    assert.ok(ui.button('安装 HEVC 扩展'), 'HEVC extension button renders');
    assert.equal(ui.button('重试本集'), undefined, 'generic retry must not show on the codec card');
    assert.equal(ui.prepares.length, 1, 'quality fallback stops after the first codec failure');
    assert.equal(downloads.length, 0, 'no download fallback for a deterministic codec failure');
    ui.unmount();
  });

  await test('soft-decode button reports the new capability before re-fetching', async () => {
    const order = [];
    const capabilityReports = [];
    const storage = new Map();
    const ui = mount({
      storage,
      prepare: async () => { order.push('prepare'); return { success: false, error: CODEC_ERROR, code: 'NO_COMPATIBLE_SOURCE' }; },
      props: { target: { seriesId: 'A', vidIndex: 1, ts: 1 } },
      apiOverrides: {
        setCodecCapability: async report => { order.push('capability'); capabilityReports.push(report); return { success: true }; },
      },
    });
    await ui.flush();
    await ui.flush();
    assert.ok(ui.button('开启软解并播放'), 'codec card renders before clicking');
    await ui.button('开启软解并播放').props.onClick();
    await ui.flush();
    assert.ok(capabilityReports.length >= 1, 'capability reported');
    assert.equal(capabilityReports[capabilityReports.length - 1].softwareDecode, true, 'reports software decode on');
    assert.ok(order.indexOf('capability') < order.lastIndexOf('prepare'),
      `capability must be reported before the re-fetch (order: ${order.join(',')})`);
    assert.equal(ui.prepares.length, 2, 'retry re-fetches the stream');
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

  if (failures) { console.error(`${failures} codec error check(s) failed`); process.exitCode = 1; }
  else console.log('3/3 codec error checks passed');
}

if (require.main === module) main();
