/* eslint-disable no-console */

'use strict';

const assert = require('assert');
const lp = require('../../lib/strategies/PrecisePlanner');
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

const sessy = {
  batCapacity: 5.5,
  chargeSpeeds: [{ power: 2200, eff: 0.892 }, { power: 1280, eff: 0.92 }, { power: 1740, eff: 0.907 }],
  dischargeSpeeds: [{ power: 1650, eff: 0.906 }, { power: 1280, eff: 0.915 }, { power: 1470, eff: 0.911 }],
};
const flatNet = (n, deficitW, surplusW = 0) => Array.from({ length: n }, () => ({
  deficitW, surplusW, usableDeficitW: deficitW, usableSurplusW: surplusW,
}));
const HIGH = 8;
const prices = Array.from({ length: 16 }, (_, t) => (t < HIGH ? 0.39 : 0.33));
const run = (planner, deficitW, gap, extra = {}) => {
  const plan = planner.plan({
    prices, exportPrices: prices.map((p) => p - gap), priceInterval: 60, minPriceDelta: 0.03, wearCost: 0.07, soc: 50, net: flatNet(16, deficitW), ...sessy, ...extra,
  });
  return Object.values(plan).filter((s) => s.power < 0);
};
const show = (slots) => slots.map((s) => `${s.block} ${s.power}`).join(', ');

Object.entries({ light, lp }).forEach(([name, planner]) => {
  test(`${name}: low home use, small export gap: discharge at efficient power instead of XOM`, () => {
    const out = run(planner, 250, 0.0168);
    assert(out.length > 0 && out.every((s) => s.block === 'discharge'), show(out));
  });
  test(`${name}: higher home use, small export gap: XOM`, () => {
    const out = run(planner, 700, 0.0168);
    assert(out.length > 0 && out.every((s) => s.block === 'xom'), show(out));
  });
  test(`${name}: low home use, big export gap: XOM`, () => {
    const out = run(planner, 250, 0.08);
    assert(out.length > 0 && out.every((s) => s.block === 'xom'), show(out));
  });
  test(`${name}: XOM at low home use takes the low-power loss from the battery`, () => {
    const out = run(planner, 300, 0.033).slice(0, 6);
    assert(out.length === 6 && out.every((s) => s.block === 'xom'), show(out));
    const acKwh = out.reduce((a, s) => a - (s.power / 1000), 0);
    const effPct = (100 * acKwh) / (sessy.batCapacity * ((50 - out[5].soc) / 100));
    assert(effPct > 84 && effPct < 90, `${effPct}`);
  });
  test(`${name}: small surplus while grid charging pays: charge at efficient power, not hold`, () => {
    const p = [...Array(8).fill(0.1), ...Array(8).fill(0.45)];
    const plan = planner.plan({
      prices: p, exportPrices: p.map((x) => x - 0.005), priceInterval: 60, minPriceDelta: 0.03, wearCost: 0.07, soc: 40, net: [...flatNet(8, 0, 200), ...flatNet(8, 700)], ...sessy,
    });
    const charging = Object.values(plan).filter((s) => s.power > 0);
    assert(charging.length > 0 && charging.every((s) => s.block === 'charge'), show(charging));
  });
});

test('light: tiny surplus while grid charging pays: a small charge costs about its efficient energy', () => {
  const p = [...Array(8).fill(0.1), ...Array(8).fill(0.45)];
  const base = {
    prices: p, exportPrices: p.map((x) => x - 0.005), priceInterval: 15, minPriceDelta: 0.03, wearCost: 0.07, soc: 40, ...sessy,
  };
  const scoreFor = (surplusW, power, block) => light.planEach({
    ...base,
    net: [...flatNet(8, 0, surplusW), ...flatNet(8, 700)],
    candidates: [[Object.fromEntries(p.map((_, t) => [t, { power: t ? 0 : power, block: t ? 'idle' : block }]))]],
  }).scores[0].cost;
  const costPerKwh = (surplusW) => (scoreFor(surplusW, 108, 'charge') - scoreFor(surplusW, 0, 'idle')) / 0.027;
  assert(Math.abs(costPerKwh(50) - costPerKwh(0)) < 0.02, `${costPerKwh(50)} vs ${costPerKwh(0)}`);
});

test('light: one step from a tiny surplus is planned as an efficient charge', () => {
  const p = [0.1, ...Array(8).fill(0.45)];
  [0, 50].forEach((surplusW) => {
    const [first] = Object.values(light.plan({
      prices: p, exportPrices: p.map((x) => x - 0.005), priceInterval: 15, minPriceDelta: 0.03, wearCost: 0.07, soc: 99.5, net: [...flatNet(1, 0, surplusW), ...flatNet(8, 700)], ...sessy,
    }));
    assert(first.block === 'charge' && first.power > 90 && first.power < 125, `${surplusW} W: ${first.block} ${first.power}`);
  });
});

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exitCode = failed ? 1 : 0;
