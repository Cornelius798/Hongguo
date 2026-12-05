const assert = require('node:assert/strict');
const { test } = require('node:test');
const order = require('./source-order');

test('playback source order drops unknowns, duplicates and appends missing providers', () => {
  assert.deepEqual(order.getSourceOrder(), ['openhongguo', 'sdk', 'app', 'djapi', 'web']);
  assert.deepEqual(order.normalizeSourceOrder(['sdk', 'bad', 'sdk', 'app']), ['sdk', 'app', 'openhongguo', 'djapi', 'web']);
  assert.deepEqual(order.normalizeSourceOrder([]), ['openhongguo', 'sdk', 'app', 'djapi', 'web']);
  assert.deepEqual(order.setSourceOrder(['web', 'sdk']), ['web', 'sdk', 'openhongguo', 'app', 'djapi']);
  assert.deepEqual(order.getSourceOrder(), ['web', 'sdk', 'openhongguo', 'app', 'djapi']);
  order.setSourceOrder(['openhongguo', 'sdk', 'app', 'djapi', 'web']);
});

test('disabled sources are hidden from the active order but kept in the base order', () => {
  order.setSourceOrder(['openhongguo', 'sdk', 'app', 'djapi', 'web']);
  assert.deepEqual(order.setDisabledSourceIds(['djapi', 'web']), ['djapi', 'web']);
  assert.deepEqual(order.getSourceOrder(), ['openhongguo', 'sdk', 'app']);
  assert.deepEqual(order.setDisabledSourceIds(['nope']), []);
  assert.deepEqual(order.getSourceOrder(), ['openhongguo', 'sdk', 'app', 'djapi', 'web']);
  order.setDisabledSourceIds([]);
});
