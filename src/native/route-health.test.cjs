const assert = require('node:assert/strict');
const { test } = require('node:test');
const health = require('./route-health');

test('route health breaker trips on consecutive EMPTY_RESPONSE with exponential backoff', () => {
  health.reset();
  const t0 = 1_000_000;
  // First empty response: 30s backoff.
  assert.equal(health.recordFailure('djapi', 'EMPTY_RESPONSE', t0), 30000);
  assert.equal(health.isInBackoff('djapi', t0 + 1000), true);
  assert.equal(health.isInBackoff('djapi', t0 + 30000), false);
  assert.equal(health.isInBackoff('djapi', t0 + 30001), false);
  // Second consecutive empty response: 60s backoff.
  assert.equal(health.recordFailure('djapi', 'EMPTY_RESPONSE', t0 + 31000), 60000);
  assert.equal(health.isInBackoff('djapi', t0 + 31000 + 60000), false);
  // Third: 120s.
  assert.equal(health.recordFailure('djapi', 'EMPTY_RESPONSE', t0 + 92000), 120000);
  // Backoff caps at 5 minutes.
  health.recordFailure('djapi', 'EMPTY_RESPONSE', t0 + 212000); // 4th: 240s
  assert.equal(health.recordFailure('djapi', 'EMPTY_RESPONSE', t0 + 452000), 300000); // 5th: capped 300s
  assert.equal(health.recordFailure('djapi', 'EMPTY_RESPONSE', t0 + 752000), 300000); // 6th: still capped
  health.reset();
});

test('route health breaker ignores non-empty failures and unknown routes', () => {
  health.reset();
  const t0 = 2_000_000;
  assert.equal(health.recordFailure('djapi', 'HTTP_500', t0), 0);
  assert.equal(health.recordFailure('djapi', 'TIMEOUT', t0), 0);
  assert.equal(health.recordFailure('djapi', 'NETWORK_ERROR', t0), 0);
  assert.equal(health.recordFailure('djapi', 'BUSINESS_REJECTED', t0), 0);
  assert.equal(health.isInBackoff('djapi', t0 + 1000), false);
  assert.equal(health.recordFailure('api', 'EMPTY_RESPONSE', t0), 0); // 'api' is not a known route
  assert.equal(health.recordFailure('nope', 'EMPTY_RESPONSE', t0), 0);
  assert.equal(health.recordSuccess('api'), false);
  health.reset();
});

test('one success restores a tripped route', () => {
  health.reset();
  const t0 = 3_000_000;
  health.recordFailure('app', 'EMPTY_RESPONSE', t0);
  assert.equal(health.isInBackoff('app', t0 + 1000), true);
  assert.equal(health.recordSuccess('app'), true);
  assert.equal(health.isInBackoff('app', t0 + 1000), false);
  assert.equal(health.getState('app').consecutiveEmpty, 0);
  health.reset();
});

test('filterOrder skips routes in backoff but never empties the list', () => {
  health.reset();
  const t0 = 4_000_000;
  const order = ['openhongguo', 'sdk', 'app', 'djapi', 'web'];
  assert.deepEqual(health.filterOrder(order, t0), order);
  health.recordFailure('djapi', 'EMPTY_RESPONSE', t0);
  assert.deepEqual(health.filterOrder(order, t0 + 1000), ['openhongguo', 'sdk', 'app', 'web']);
  // After the backoff expires the route comes back.
  assert.deepEqual(health.filterOrder(order, t0 + 30001), order);
  // All routes in backoff: keep the one with the shortest remaining backoff.
  health.recordFailure('openhongguo', 'EMPTY_RESPONSE', t0);
  health.recordFailure('sdk', 'EMPTY_RESPONSE', t0);
  health.recordFailure('app', 'EMPTY_RESPONSE', t0);
  health.recordFailure('djapi', 'EMPTY_RESPONSE', t0);
  health.recordFailure('web', 'EMPTY_RESPONSE', t0);
  // openhongguo tripped first at t0 (30s); the others tripped at t0 too, so the
  // first in order with the shortest remaining wins (all equal -> first).
  assert.deepEqual(health.filterOrder(order, t0 + 1000), ['openhongguo']);
  health.reset();
});

test('filterOrder keeps the soonest-recovering route when all are in backoff', () => {
  health.reset();
  const t0 = 5_000_000;
  // web tripped twice (60s), djapi once (30s).
  health.recordFailure('web', 'EMPTY_RESPONSE', t0);
  health.recordFailure('web', 'EMPTY_RESPONSE', t0 + 1000);
  health.recordFailure('djapi', 'EMPTY_RESPONSE', t0 + 1000);
  assert.deepEqual(
    health.filterOrder(['djapi', 'web'], t0 + 2000),
    ['djapi'],
  );
  health.reset();
});
