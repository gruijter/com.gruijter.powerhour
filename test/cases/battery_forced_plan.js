/* eslint-disable no-console */

'use strict';

// lib/strategies/ForcedPlan.js: the plan follows a forced battery mode until it ends. Run: node test/cases/battery_forced_plan.js

const assert = require('assert');
const ForcedPlan = require('../../lib/strategies/ForcedPlan');
const light = require('../../lib/strategies/LightPlanner');

let failed = 0;
const test = (name, fn) => {
  try {
    fn();
    console.log(`ok   ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`FAIL ${name}\n     ${err.message}`);
  }
};

const N = 96; // 24 h of 15 min
const hour = (i) => Math.floor(i / 4) % 24;
const speeds = {
  chargeSpeeds: [{ power: 2000, eff: 0.9 }],
  dischargeSpeeds: [{ power: 2000, eff: 0.9 }],
};
// Cheap at night, expensive in the evening: Smart would discharge around 18-22 h.
const prices = Array.from({ length: N }, (_, i) => (hour(i) >= 18 && hour(i) < 22 ? 0.45 : 0.15));
const net = Array.from({ length: N }, (_, i) => {
  const solar = hour(i) >= 10 && hour(i) < 14;
  return {
    surplusW: solar ? 1500 : 0, deficitW: solar ? 0 : 400, usableSurplusW: solar ? 1500 : 0, usableDeficitW: solar ? 0 : 400,
  };
});
const base = {
  prices,
  exportPrices: prices,
  priceInterval: 15,
  startMinute: 0,
  minPriceDelta: 0.02,
  wearCost: 0.02,
  batCapacity: 5,
  soc: 50,
  homePowerUsage: 300,
  net,
  ...speeds,
};
const slots = (plan) => Object.keys(plan).map(Number).sort((a, b) => a - b).map((t) => plan[t]);
const planRest = (opts) => light.plan(opts);

test('smart plan discharges in the evening (the case to fix)', () => {
  assert.ok(slots(light.plan(base)).some((s) => s.power < 0));
});

test('save up without end: never discharges, charges only from solar', () => {
  const plan = ForcedPlan.plan({ ...base, forced: { mode: 'hold', slots: N } }, planRest);
  const list = slots(plan);
  assert.strictEqual(list.length, N);
  assert.ok(list.every((s) => s.power >= 0), 'no discharge');
  list.forEach((s, t) => {
    if (s.power > 0) assert.ok(net[t].usableSurplusW > 0, `charge at ${t} without solar`);
  });
  assert.ok(list.some((s) => s.power > 0), 'charges from solar');
  assert.ok(list.every((s) => s.block === 'hold'));
  for (let t = 1; t < N; t += 1) assert.ok(list[t].soc >= list[t - 1].soc);
});

test('save up for 2 hours: no discharge then, Smart after from the same level', () => {
  const plan = ForcedPlan.plan({ ...base, forced: { mode: 'hold', slots: 8 } }, planRest);
  const list = slots(plan);
  assert.strictEqual(list.length, N);
  assert.ok(list.slice(0, 8).every((s) => s.power === 0 && s.soc === 50));
  assert.ok(list.slice(8).some((s) => s.power < 0), 'Smart discharges in the evening after the forced part');
});

test('force charge: full power until full, then idle', () => {
  const list = slots(ForcedPlan.plan({ ...base, forced: { mode: 'charge', slots: N } }, planRest));
  assert.strictEqual(list[0].power, 2000);
  assert.strictEqual(list[0].block, 'charge');
  assert.strictEqual(list[N - 1].soc, 100);
  assert.strictEqual(list[N - 1].power, 0);
  assert.strictEqual(list[N - 1].block, 'idle');
});

test('force discharge: full power until empty, then idle', () => {
  const list = slots(ForcedPlan.plan({ ...base, forced: { mode: 'discharge', slots: N } }, planRest));
  assert.strictEqual(list[0].power, -2000);
  assert.strictEqual(list[N - 1].soc, 0);
  assert.strictEqual(list[N - 1].block, 'idle');
});

test('force rest: flat at the start level', () => {
  const list = slots(ForcedPlan.plan({ ...base, forced: { mode: 'idle', slots: N } }, planRest));
  assert.ok(list.every((s) => s.power === 0 && s.soc === 50 && s.block === 'idle'));
});

test('group: save up splits solar, no battery discharges', () => {
  const opts = {
    ...base, batteries: [{ ...speeds, batCapacity: 5, soc: 20 }, { ...speeds, batCapacity: 5, soc: 80 }], forced: { mode: 'hold', slots: N },
  };
  const plans = ForcedPlan.plan(opts, (o) => light.planEach(o));
  assert.strictEqual(plans.length, 2);
  plans.forEach((p) => assert.ok(slots(p).every((s) => s.power >= 0)));
  const total = (t) => plans.reduce((a, p) => a + p[t].power, 0);
  const noon = 4 * 11;
  assert.ok(total(noon) <= 1500, 'not more than the solar surplus');
});

test('group with an end: Smart takes over for each battery', () => {
  const opts = {
    ...base, batteries: [{ ...speeds, batCapacity: 5, soc: 50 }, { ...speeds, batCapacity: 5, soc: 50 }], forced: { mode: 'hold', slots: 8 },
  };
  const plans = ForcedPlan.plan(opts, (o) => light.planEach(o));
  plans.forEach((p) => assert.strictEqual(Object.keys(p).length, N));
});

test('forcedSlots: up to and including the slot the mode ends in', () => {
  const startMs = 0;
  const slotMs = 15 * 60 * 1000;
  assert.strictEqual(ForcedPlan.forcedSlots({
    untilMs: null, startMs, priceInterval: 15, slots: N,
  }), N);
  assert.strictEqual(ForcedPlan.forcedSlots({
    untilMs: 2 * slotMs, startMs, priceInterval: 15, slots: N,
  }), 2);
  assert.strictEqual(ForcedPlan.forcedSlots({
    untilMs: 2.5 * slotMs, startMs, priceInterval: 15, slots: N,
  }), 3);
  assert.strictEqual(ForcedPlan.forcedSlots({
    untilMs: 999 * slotMs, startMs, priceInterval: 15, slots: N,
  }), N);
});

test('restOptions: per-slot inputs shift, start level carried over', () => {
  const rest = ForcedPlan.restOptions({
    ...base, startMinute: 7, forced: { mode: 'hold', slots: 4 }, socBounds: { 2: { max: 0 }, 10: { min: 100 } }, taxRefund: { perKwh: 0.1, c: 1, nextMonthIdx: 20 },
  }, 4, [63]);
  assert.strictEqual(rest.prices.length, N - 4);
  assert.strictEqual(rest.net.length, N - 4);
  assert.strictEqual(rest.soc, 63);
  assert.strictEqual(rest.startMinute, 0);
  assert.strictEqual(rest.forced, undefined);
  assert.deepStrictEqual(rest.socBounds, { 6: { min: 100 } });
  assert.strictEqual(rest.taxRefund.nextMonthIdx, 16);
});

test('charge 2 hours, then back to save up: no discharge after', () => {
  const list = slots(ForcedPlan.plan({ ...base, forced: { mode: 'charge', slots: 8, then: 'hold' } }, planRest));
  assert.strictEqual(list.length, N);
  assert.strictEqual(list[0].block, 'charge');
  assert.ok(list.slice(8).every((s) => s.power >= 0 && s.block === 'hold'));
});

if (failed) {
  console.log(`\n${failed} failed`);
  process.exitCode = 1;
}
