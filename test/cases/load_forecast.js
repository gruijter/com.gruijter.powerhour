'use strict';

const assert = require('assert');
const L = require('../../lib/strategies/LoadForecastStrategy');

const H = 3600 * 1000;
// Monday 2026-10-19 00:00 UTC; hourly entries, 500 W except 18:00 at 3000 W
const week = (from, days) => {
  const out = [];
  for (let i = 0; i < days * 24; i += 1) out.push({ t: from + i * H, v: i % 24 === 18 ? 3000 : 500 });
  return out;
};
const mon = Date.UTC(2026, 9, 19);
const current = L.initializeProfile().map((d) => d.map(() => 800));

// Nightly retrain on one week: every hour has 1 sample, half way from the learned value.
let r = L.processHistoricData({
  powerEntries: week(mon, 7), currentWeeklyProfile: current, timezone: 'UTC', minSamples: 2,
});
assert.strictEqual(r.weeklyProfile[1][0], 650, 'one sample per hour: blended');

// Two weeks: 2 samples per hour, history replaces.
r = L.processHistoricData({
  powerEntries: week(mon - 7 * 24 * H, 14), currentWeeklyProfile: current, timezone: 'UTC', minSamples: 2,
});
assert.strictEqual(r.weeklyProfile[1][0], 500, 'two samples: from history');

// An unlearned slot (0) is filled from one week of history.
const partly = current.map((d) => [...d]);
partly[1][8] = 0;
r = L.processHistoricData({
  powerEntries: week(mon, 7), currentWeeklyProfile: partly, timezone: 'UTC', minSamples: 2,
});
assert.ok(r.weeklyProfile[1][8] > 0 && r.weeklyProfile[1][8] !== 800, 'unlearned slot filled');
assert.strictEqual(r.weeklyProfile[1][9], 650);

// From scratch (minSamples 1): one week is used.
r = L.processHistoricData({ powerEntries: week(mon, 7), currentWeeklyProfile: L.initializeProfile(), timezone: 'UTC' });
assert.ok(r.weeklyProfile[1][72] > 1000, 'evening peak learned');

// Nothing learned yet: a fixed home load, never 0 W.
const D = 24 * H;
const Q = H / 4;
const series = (profile, from, to) => L.getLoadSeries(profile, from, to, 'UTC');
assert.ok(series(L.initializeProfile(), mon, mon + D).every((v) => v === 300), 'empty profile: 300 W');
assert.ok(series(null, mon, mon + D).every((v) => v === 300), 'no profile: 300 W');
assert.strictEqual(L.calculateForecast({ weeklyProfile: L.initializeProfile(), timestamp: new Date(mon) }).totalTodayKwh, 7.2);

// One learned slot: used for the same time on other days, its mean elsewhere.
const one = L.getStrategy({ currentPower: 700, weeklyProfile: L.initializeProfile(), timestamp: new Date(mon + 12 * H) }).weeklyProfile;
assert.deepStrictEqual(series(one, mon + D + 12 * H, mon + D + 12 * H + 2 * Q), [700, 700]);

// Learned days fill the others with the mean per time of day.
const two = L.initializeProfile();
two[1].fill(400);
two[2].fill(800);
assert.strictEqual(series(two, mon + 2 * D, mon + 2 * D + Q)[0], 600, 'mean of learned days');
assert.strictEqual(series(two, mon, mon + Q)[0], 400, 'learned day unchanged');

// Retrain on one day: other days stay unlearned and follow that day, evening peak included.
r = L.processHistoricData({ powerEntries: week(mon, 1), currentWeeklyProfile: L.initializeProfile(), timezone: 'UTC' });
assert.ok(r.weeklyProfile[2].every((v) => v === 0), 'day without history stays unlearned');
assert.deepStrictEqual(series(r.weeklyProfile, mon + D, mon + 2 * D), series(r.weeklyProfile, mon, mon + D));

// A slot learned live on a day without history is kept; its neighbours stay unlearned.
const live = L.initializeProfile();
live[3][40] = 900;
r = L.processHistoricData({
  powerEntries: week(mon, 1), currentWeeklyProfile: live, timezone: 'UTC', minSamples: 2,
});
assert.deepStrictEqual(r.weeklyProfile[3].slice(39, 42), [0, 900, 0]);

// The battery plan uses the battery where it used to stay flat.
const Light = require('../../lib/strategies/LightPlanner');
const Control = require('../../lib/strategies/BatteryControl');

const prices = Array.from({ length: 144 }, (_, i) => ((i % 96) < 20 ? 0.15 : 0.27));
const socEnd = (load) => {
  const plan = Light.plan({
    prices,
    exportPrices: prices.map((p) => p - 0.15),
    priceInterval: 15,
    soc: 83,
    batCapacity: 10,
    minPriceDelta: 0.02,
    net: load.map((w) => ({
      surplusW: 0, deficitW: w, usableSurplusW: 0, usableDeficitW: w, limitW: null, penaltyPerKw: null, exportLimitW: null,
    })),
    ...Control.planOptionsFor('self_consumption', false),
  });
  const slots = Object.values(plan.scheme || plan);
  return slots[slots.length - 1].soc;
};
assert.strictEqual(socEnd(prices.map(() => 0)), 83, '0 W: flat');
assert.ok(socEnd(series(L.initializeProfile(), mon, mon + 144 * Q)) < 60, 'unlearned home: battery is used');
console.log('load forecast tests passed');
