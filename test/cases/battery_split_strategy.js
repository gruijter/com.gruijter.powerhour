/* eslint-disable no-console */

'use strict';

// Battery split choice (setting batterySplit): efficient, balanced, equal. Run: node test/cases/battery_split_strategy.js

const assert = require('assert');
const BatterySplit = require('../../lib/strategies/BatterySplit');
const light = require('../../lib/strategies/LightPlanner');
const lp = require('../../lib/strategies/PrecisePlanner');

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

const speed = { power: 1000, eff: 0.95 };
const bat = (socPct, extra = {}) => ({
  socPct, speed, maxW: 2200, active: false, costClass: 0, cycles: 0, capKwh: 5, ...extra,
});
const used = (share) => share.filter((w) => w > 1).length;

test('efficient: low load on one battery (unchanged)', () => {
  const share = BatterySplit.split([bat(98), bat(67), bat(40)], 500, false);
  assert.strictEqual(used(share), 1);
  assert.ok(share[0] > 499, 'fullest one when all else is equal');
});

test('efficient: cost class beats charge level (the forum case)', () => {
  const share = BatterySplit.split([bat(98, { costClass: 1 }), bat(30)], 500, false);
  assert.ok(share[1] > 499, 'the cheaper battery drains first');
});

test('equal: shares below min power drop batteries (forum: 3 x 200 W none on)', () => {
  const share = BatterySplit.split([bat(60, { minW: 250 }), bat(60, { minW: 250 }), bat(60, { minW: 250 })], 600, false, undefined, 'equal');
  assert.strictEqual(used(share), 2);
  share.filter((w) => w > 1).forEach((w) => assert.ok(w >= 250));
});

test('equal: one battery left keeps the whole load', () => {
  const share = BatterySplit.split([bat(60, { minW: 250 }), bat(40, { minW: 250 })], 200, false, undefined, 'equal');
  assert.strictEqual(used(share), 1);
  assert.ok(share[0] > 199);
});

test('balanced: levels more than 20 % apart, the fullest works', () => {
  const share = BatterySplit.split([bat(98, { costClass: 1 }), bat(30)], 500, false, undefined, 'balanced');
  assert.ok(share[0] > 499);
});

test('balanced: within 20 %, as efficient', () => {
  const share = BatterySplit.split([bat(60, { costClass: 1 }), bat(45)], 500, false, undefined, 'balanced');
  assert.ok(share[1] > 499);
});

test('balanced: once balancing, it goes on down to 10 % (no flip-flop)', () => {
  const busy = BatterySplit.split([bat(60, { costClass: 1, active: true }), bat(45)], 500, false, undefined, 'balanced');
  assert.ok(busy[0] > 499, 'the leader keeps working at 15 %');
  const done = BatterySplit.split([bat(54, { costClass: 1, active: true }), bat(45)], 500, false, undefined, 'balanced');
  assert.ok(done[1] > 499, 'back to efficient below 10 %');
});

test('balanced charging: the emptiest charges first', () => {
  const share = BatterySplit.split([bat(90), bat(20, { costClass: 1 })], 500, true, undefined, 'balanced');
  assert.ok(share[1] > 499);
});

test('equal: all batteries work, by stored energy', () => {
  const share = BatterySplit.split([bat(80, { capKwh: 10 }), bat(80, { capKwh: 5 })], 900, false, undefined, 'equal');
  assert.strictEqual(used(share), 2);
  assert.ok(Math.abs(share[0] - 600) < 1 && Math.abs(share[1] - 300) < 1, `got ${share}`);
});

test('equal: a full battery takes no charge, the rest goes to the others', () => {
  const share = BatterySplit.split([bat(50), bat(50, { maxW: 0 })], 1000, true, undefined, 'equal');
  assert.ok(Math.abs(share[0] - 1000) < 1 && share[1] === 0);
});

// The forum case over time: 3 batteries, 500 W XOM discharge, 15 min steps.
const run = (strategy) => {
  const socs = [98, 67, 40];
  const classes = [1, 0, 0];
  const active = [false, false, false];
  for (let t = 0; t < 40; t += 1) {
    const share = BatterySplit.split(socs.map((s, i) => bat(s, {
      costClass: classes[i], active: active[i], maxW: s > 0.1 ? 2200 : 0,
    })), 500, false, BatterySplit.HYSTERESIS_PCT, strategy);
    share.forEach((w, i) => {
      socs[i] = Math.max(0, socs[i] - ((w * 0.25) / 5000) * 100);
      active[i] = w > 10;
    });
  }
  return socs;
};

test('forum case: efficient empties one battery while another is full', () => {
  const socs = run('efficient');
  assert.ok(Math.min(...socs) < 1 && Math.max(...socs) > 90, `got ${socs.map(Math.round)}`);
});

test('forum case: balanced keeps the levels within about 20 %', () => {
  const socs = run('balanced');
  assert.ok(Math.max(...socs) - Math.min(...socs) <= 25, `got ${socs.map(Math.round)}`);
});

test('forum case: equal keeps the levels together', () => {
  const socs = run('equal');
  assert.ok(Math.max(...socs) - Math.min(...socs) <= 60, `got ${socs.map(Math.round)}`);
  assert.ok(socs.every((s) => s > 0), 'none empty');
});

// Planners: the choice reaches the plan.
const N = 48;
const prices = Array.from({ length: N }, (_, i) => (i >= 36 && i < 44 ? 0.5 : 0.15));
const speeds = { chargeSpeeds: [{ power: 2000, eff: 0.92 }], dischargeSpeeds: [{ power: 2000, eff: 0.92 }] };
const groupOpts = (batterySplit) => ({
  prices,
  exportPrices: prices,
  priceInterval: 15,
  startMinute: 0,
  minPriceDelta: 0.02,
  wearCost: 0.02,
  homePowerUsage: 400,
  batteries: [{ ...speeds, batCapacity: 5, soc: 90 }, { ...speeds, batCapacity: 5, soc: 40 }],
  ...(batterySplit ? { batterySplit } : {}),
});
const discharging = (plan) => Object.values(plan).filter((s) => s.power < 0).length;

test('light planner: equal lets both batteries discharge', () => {
  const plans = light.planEach(groupOpts('equal'));
  assert.ok(discharging(plans[0]) > 0 && discharging(plans[1]) > 0);
});

test('LP: equal lets both batteries discharge', () => {
  const plans = lp.planEach(groupOpts('equal'));
  assert.ok(discharging(plans[0]) > 0 && discharging(plans[1]) > 0);
});

test('planners: no setting is the same as efficient', () => {
  assert.deepStrictEqual(light.planEach(groupOpts()), light.planEach(groupOpts('efficient')));
});

if (failed) {
  console.log(`\n${failed} failed`);
  process.exitCode = 1;
}
