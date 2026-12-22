'use strict';
// Per-carrier rate limiter: at most `perMinute` calls, spaced at least `minGapMs` apart,
// one at a time, plus an optional daily cap. A 429 from the carrier pauses that carrier.

function createLimiter(name, { perMinute = 30, minGapMs = 1000, dailyCap = 0 } = {}) {
  let chain = Promise.resolve();
  const stamps = [];
  let pausedUntil = 0;
  let today = '', countToday = 0;
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  async function waitTurn() {
    for (;;) {
      const now = Date.now();
      const day = new Date().toISOString().slice(0, 10);
      if (day !== today) { today = day; countToday = 0; }
      if (dailyCap && countToday >= dailyCap) throw new Error(`${name} daily limit of ${dailyCap} calls reached`);
      while (stamps.length && now - stamps[0] > 60000) stamps.shift();
      const last = stamps[stamps.length - 1] || 0;
      let wait = Math.max(0, pausedUntil - now, last + minGapMs - now);
      if (stamps.length >= perMinute) wait = Math.max(wait, stamps[0] + 60000 - now);
      if (wait <= 0) { stamps.push(now); countToday++; return; }
      await sleep(wait);
    }
  }

  return {
    name,
    /** Run fn when the limiter allows; calls are serialised. */
    schedule(fn) {
      const p = chain.then(waitTurn).then(fn);
      chain = p.catch(() => {});
      return p;
    },
    /** Carrier said "too many requests": back off. */
    pause(ms) { pausedUntil = Math.max(pausedUntil, Date.now() + ms); },
    stats() { return { name, lastMinute: stamps.filter(t => Date.now() - t < 60000).length, today: countToday, perMinute, dailyCap, pausedUntil: pausedUntil > Date.now() ? new Date(pausedUntil).toISOString() : null }; },
  };
}

module.exports = { createLimiter };
