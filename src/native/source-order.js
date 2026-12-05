// SPDX-License-Identifier: GPL-3.0-only
'use strict';

const SOURCE_IDS = Object.freeze(['openhongguo', 'sdk', 'app', 'djapi', 'web']);
let activeOrder = [...SOURCE_IDS];
let disabledIds = new Set();

function normalizeSourceOrder(input) {
  const requested = Array.isArray(input) ? input.map(String) : [];
  const order = [];
  for (const id of requested) {
    if (SOURCE_IDS.includes(id) && !order.includes(id)) order.push(id);
  }
  for (const id of SOURCE_IDS) if (!order.includes(id)) order.push(id);
  return order;
}

function setSourceOrder(value) {
  activeOrder = normalizeSourceOrder(value);
  return [...activeOrder];
}

// 远端取源配置可以关闭个别播放源：被关闭的源保留在基础顺序里（恢复时不用
// 重新排序），但 getSourceOrder() 不再返回它，播放循环也就跳过它。
function setDisabledSourceIds(value) {
  const ids = Array.isArray(value) ? value.map(String) : [];
  disabledIds = new Set(ids.filter(id => SOURCE_IDS.includes(id)));
  return [...disabledIds];
}

function getDisabledSourceIds() {
  return [...disabledIds];
}

function getSourceOrder() {
  return activeOrder.filter(id => !disabledIds.has(id));
}

module.exports = { SOURCE_IDS, normalizeSourceOrder, setSourceOrder, setDisabledSourceIds, getDisabledSourceIds, getSourceOrder };
