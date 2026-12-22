'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { createLimiter } = require('../src/ratelimit');

test('limiter spaces calls and runs them one at a time', async () => {
  const l = createLimiter('T', { perMinute: 100, minGapMs: 50 });
  const times = [];
  let active = 0, maxActive = 0;
  await Promise.all([1, 2, 3, 4].map(() => l.schedule(async () => { active++; maxActive = Math.max(maxActive, active); times.push(Date.now()); await new Promise(r => setTimeout(r, 5)); active--; })));
  assert.equal(maxActive, 1);
  for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] >= 45, `gap ${times[i] - times[i - 1]}`);
});

test('limiter respects pause and daily cap', async () => {
  const l = createLimiter('T', { perMinute: 100, minGapMs: 0, dailyCap: 2 });
  l.pause(80);
  const t0 = Date.now();
  await l.schedule(async () => {});
  assert.ok(Date.now() - t0 >= 75);
  await l.schedule(async () => {});
  await assert.rejects(l.schedule(async () => {}), /daily limit/);
});
