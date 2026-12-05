import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readVideoAspectRatio, sendWatchAspectRatio } from '../watchAspectRatio.mjs';

test('readVideoAspectRatio follows the real video size, never a hardcoded ratio', () => {
  assert.equal(readVideoAspectRatio({ videoWidth: 1920, videoHeight: 1080 }), 16 / 9);
  assert.equal(readVideoAspectRatio({ videoWidth: 720, videoHeight: 1280 }), 720 / 1280);
  assert.equal(readVideoAspectRatio({ videoWidth: 1080, videoHeight: 1080 }), 1);
});

test('readVideoAspectRatio guards zero, unknown and absurd sizes', () => {
  for (const video of [null, undefined, {}, { videoWidth: 0, videoHeight: 1080 }, { videoWidth: 1920, videoHeight: 0 },
    { videoWidth: NaN, videoHeight: 1080 }, { videoWidth: 1920 }, { videoWidth: 1, videoHeight: 100 },
    { videoWidth: 100, videoHeight: 1 }]) {
    assert.equal(readVideoAspectRatio(video), null, JSON.stringify(video));
  }
});

test('sendWatchAspectRatio only reports a known ratio, with the real dimensions', () => {
  const sent = [];
  const api = { setWatchAspectRatio: (width, height) => { sent.push([width, height]); } };
  assert.equal(sendWatchAspectRatio({ videoWidth: 1920, videoHeight: 1080 }, api), true);
  assert.deepEqual(sent, [[1920, 1080]]);
  assert.equal(sendWatchAspectRatio({ videoWidth: 0, videoHeight: 0 }, api), false);
  assert.equal(sendWatchAspectRatio({ videoWidth: 1280, videoHeight: 720 }, {}), false);
  assert.equal(sent.length, 1, 'no report without a known ratio or without the bridge');
});
