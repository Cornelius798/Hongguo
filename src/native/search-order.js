// SPDX-License-Identifier: GPL-3.0-only
'use strict';

// 搜索通道顺序：与 src/native/source-order.js（播放取源）对称。
// 内置默认：App 搜索优先，官网搜索（mirror）兜底。镜像搜索在部分网络上经常超时，
// App 搜索才是通的那条；搜索页与封面兜底都已是 App 优先，这里保持一致。
const SEARCH_CHANNELS = Object.freeze(['app', 'mirror']);
let activeOrder = [...SEARCH_CHANNELS];
let disabledChannels = new Set();

function normalizeSearchOrder(input) {
  const requested = Array.isArray(input) ? input.map(String) : [];
  const order = [];
  for (const id of requested) {
    if (SEARCH_CHANNELS.includes(id) && !order.includes(id)) order.push(id);
  }
  for (const id of SEARCH_CHANNELS) if (!order.includes(id)) order.push(id);
  return order;
}

function setSearchOrder(value) {
  activeOrder = normalizeSearchOrder(value);
  return [...activeOrder];
}

function setDisabledSearchChannels(value) {
  const ids = Array.isArray(value) ? value.map(String) : [];
  disabledChannels = new Set(ids.filter(id => SEARCH_CHANNELS.includes(id)));
  return [...disabledChannels];
}

function getDisabledSearchChannels() {
  return [...disabledChannels];
}

function isSearchChannelEnabled(id) {
  return SEARCH_CHANNELS.includes(id) && !disabledChannels.has(id);
}

function getSearchOrder() {
  return activeOrder.filter(id => !disabledChannels.has(id));
}

module.exports = {
  SEARCH_CHANNELS,
  normalizeSearchOrder,
  setSearchOrder,
  setDisabledSearchChannels,
  getDisabledSearchChannels,
  isSearchChannelEnabled,
  getSearchOrder,
};
