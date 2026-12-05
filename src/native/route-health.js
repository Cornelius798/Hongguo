// SPDX-License-Identifier: GPL-3.0-only
// Route health circuit breaker (v3.0 Phase 1, item 1-2).
// Idea ported from smovie `route_health.go`; implementation is original.
// Tracks per-route success / EMPTY_RESPONSE outcomes in memory only
// (process restart clears state; nothing is persisted).
// A route that keeps returning empty responses is skipped with exponential
// backoff (30s start, doubling, max 5 minutes); one success restores it.
// Only EMPTY_RESPONSE trips the breaker: other failures (HTTP_xxx, timeout,
// network errors) are transient or handled elsewhere (explicit-rejection
// fast-fail, device-registration retry) and must not trip it.
'use strict';

const { SOURCE_IDS } = require('./source-order');

const BASE_BACKOFF_MS = 30000;
const MAX_BACKOFF_MS = 5 * 60 * 1000;
const BACKOFF_FACTOR = 2;

// route -> { consecutiveEmpty, backoffUntil, lastEmptyAt, emptyTotal, successTotal }
const states = new Map();

function stateFor(route) {
  let state = states.get(route);
  if (!state) {
    state = { consecutiveEmpty: 0, backoffUntil: 0, lastEmptyAt: 0, emptyTotal: 0, successTotal: 0 };
    states.set(route, state);
  }
  return state;
}

function isKnownRoute(route) {
  return typeof route === 'string' && SOURCE_IDS.includes(route);
}

// A successful fetch clears the breaker for that route immediately.
function recordSuccess(route) {
  if (!isKnownRoute(route)) return false;
  const state = stateFor(route);
  state.consecutiveEmpty = 0;
  state.backoffUntil = 0;
  state.successTotal += 1;
  return true;
}

// Only EMPTY_RESPONSE feeds the breaker. Returns the new backoff (ms), 0 if
// the code does not trip the breaker.
function recordFailure(route, code, now = Date.now()) {
  if (!isKnownRoute(route)) return 0;
  if (code !== 'EMPTY_RESPONSE') return 0;
  const state = stateFor(route);
  state.consecutiveEmpty += 1;
  state.emptyTotal += 1;
  state.lastEmptyAt = now;
  const backoff = Math.min(
    BASE_BACKOFF_MS * Math.pow(BACKOFF_FACTOR, state.consecutiveEmpty - 1),
    MAX_BACKOFF_MS,
  );
  state.backoffUntil = now + backoff;
  return backoff;
}

function isInBackoff(route, now = Date.now()) {
  if (!isKnownRoute(route)) return false;
  return stateFor(route).backoffUntil > now;
}

function remainingBackoffMs(route, now = Date.now()) {
  if (!isKnownRoute(route)) return 0;
  return Math.max(0, stateFor(route).backoffUntil - now);
}

// Drop routes currently in backoff, preserving order. Never returns an empty
// list for a non-empty input: if every route is in backoff, keep the one
// with the shortest remaining backoff so playback still has a chance.
function filterOrder(order, now = Date.now()) {
  const list = Array.isArray(order) ? [...order] : [];
  if (!list.length) return list;
  const available = list.filter(route => !isInBackoff(route, now));
  if (available.length) return available;
  let best = list[0];
  let bestRemaining = remainingBackoffMs(best, now);
  for (const route of list.slice(1)) {
    const remaining = remainingBackoffMs(route, now);
    if (remaining < bestRemaining) {
      best = route;
      bestRemaining = remaining;
    }
  }
  return [best];
}

function getState(route) {
  if (!isKnownRoute(route)) return null;
  return { ...stateFor(route) };
}

function reset(route) {
  if (typeof route === 'string') {
    states.delete(route);
    return;
  }
  states.clear();
}

module.exports = {
  BASE_BACKOFF_MS,
  MAX_BACKOFF_MS,
  recordSuccess,
  recordFailure,
  isInBackoff,
  remainingBackoffMs,
  filterOrder,
  getState,
  reset,
};
