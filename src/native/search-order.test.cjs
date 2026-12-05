const assert = require('node:assert/strict');
const { test } = require('node:test');
const order = require('./search-order');

test('search channel order drops unknowns, duplicates and appends missing channels', () => {
  assert.deepEqual(order.getSearchOrder(), ['app', 'mirror']);
  assert.deepEqual(order.normalizeSearchOrder(['app', 'bad', 'app']), ['app', 'mirror']);
  assert.deepEqual(order.normalizeSearchOrder([]), ['app', 'mirror']);
  assert.deepEqual(order.setSearchOrder(['app']), ['app', 'mirror']);
  assert.deepEqual(order.getSearchOrder(), ['app', 'mirror']);
  order.setSearchOrder(['app', 'mirror']);
});

test('disabled search channels are hidden from the active order but kept in the base order', () => {
  order.setSearchOrder(['app', 'mirror']);
  assert.deepEqual(order.setDisabledSearchChannels(['app']), ['app']);
  assert.equal(order.isSearchChannelEnabled('app'), false);
  assert.equal(order.isSearchChannelEnabled('mirror'), true);
  assert.deepEqual(order.getSearchOrder(), ['mirror']);
  assert.deepEqual(order.setDisabledSearchChannels(['nope']), []);
  assert.deepEqual(order.getSearchOrder(), ['app', 'mirror']);
  order.setSearchOrder(['app', 'mirror']);
  order.setDisabledSearchChannels([]);
});
