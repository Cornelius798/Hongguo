const assert = require('node:assert/strict');
const { test } = require('node:test');
const { proxySettingsChanged, PROXY_SETTING_KEYS } = require('./proxy-config');

const base = {
  proxy_enabled: false, proxy_mode: 'system', proxy_host: '', proxy_port: 7890,
  proxy_username: '', proxy_password: '', max_concurrent: 3, download_quality: 'auto',
};

test('proxySettingsChanged: non-proxy keys do not count as a proxy change', () => {
  assert.equal(proxySettingsChanged(base, { ...base, max_concurrent: 5 }), false);
  assert.equal(proxySettingsChanged(base, { ...base, download_quality: '1080p' }), false);
  // Same proxy values, explicitly re-set: not a change.
  assert.equal(proxySettingsChanged(base, { ...base, proxy_mode: 'system' }), false);
});

test('proxySettingsChanged: each proxy key counts when it changes', () => {
  for (const key of PROXY_SETTING_KEYS) {
    const changed = { ...base, [key]: key === 'proxy_port' ? 8080 : key === 'proxy_enabled' ? true : 'x' };
    assert.equal(proxySettingsChanged(base, changed), true, key);
  }
});

test('proxySettingsChanged: toggling proxy off counts as a change', () => {
  const enabled = { ...base, proxy_enabled: true, proxy_mode: 'custom', proxy_host: '127.0.0.1', proxy_port: 7890 };
  assert.equal(proxySettingsChanged(enabled, { ...enabled, proxy_enabled: false }), true);
  assert.equal(proxySettingsChanged(base, base), false);
  assert.equal(proxySettingsChanged(null, base), true);
});
