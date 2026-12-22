/* eslint-disable no-console */

'use strict';

// Unit cases for a discharge under the max. export in BatteryControl (decide, xomStep). The closed loop is in
// fuse_guard_sim.js (22). Run: node test/cases/export_cap.js

const assert = require('assert');
const BatteryControl = require('../../lib/strategies/BatteryControl');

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

const NOW = 1e12;
const full = (over) => BatteryControl.decide({
  mode: 'discharge', slot: null, now: NOW, gridW: 0, batteryW: 0, socPct: 60, capacityKwh: 5, maxChargeW: 2200, maxDischargeW: 1650, minDischargeW: 140, minSocPct: 10, ...over,
});
const decide = (over) => full(over).powerW;
const capped = (w, over = {}) => decide({
  capped: true, xomStepW: w, xomNeedW: w, capMinW: 170, ...over,
});

test('xomStep settle: a rise waits for the previous one to show, then goes to the target at once; 30-100 W follows by half', () => {
  const step = (o) => BatteryControl.xomStep({ settle: true, ...o });
  assert.deepStrictEqual(step({ prevW: -400, targetW: -550, now: NOW }), { w: -400, riseSince: NOW });
  assert.deepStrictEqual(step({ prevW: -400, targetW: -500, now: NOW }), { w: -450, riseSince: null });
  assert.deepStrictEqual(step({ prevW: -400, targetW: -430, now: NOW }), { w: -400, riseSince: NOW });
  assert.deepStrictEqual(step({
    prevW: -400, targetW: -900, riseSince: NOW, now: NOW + 20000,
  }), { w: -900, riseSince: null });
  assert.strictEqual(step({ prevW: -900, targetW: -300, now: NOW }).w, -300, 'less: at once');
});

test('decide: discharge follows the zero on the meter share, up to the planned power, 0 below the minimum', () => {
  assert.strictEqual(decide({}), -1650);
  assert.strictEqual(capped(-200), -200);
  assert.strictEqual(capped(-100), 0);
  assert.strictEqual(capped(-5000), -1650);
  const slot = { block: 'discharge', soc: 50, endMs: NOW + 3600000 };
  assert.strictEqual(capped(-900, { mode: 'smart', slot }), -500, 'planned power');
  assert.strictEqual(capped(-900, { mode: 'smart', slot: { ...slot, soc: 60 } }), 0, 'planned SoC reached');
  assert.strictEqual(capped(-200, { minW: 50 }), 50, 'the fuse keeps priority');
});

test('decide: below the minimum it stops at once and starts again only on a lasting need', () => {
  const stop = full({
    capped: true, xomStepW: -120, xomNeedW: -120, avgXomW: -200, batteryW: -200, state: { dischargeOn: true },
  });
  assert.strictEqual(stop.powerW, 0);
  assert.strictEqual(stop.state.dischargeOn, false);
  assert.strictEqual(capped(-200, { avgXomW: -120, state: stop.state }), 0);
  assert.strictEqual(capped(-200, { avgXomW: -160, state: stop.state }), -200);
});

test('decide: export only charges the battery after 30 s without discharge', () => {
  let r = full({
    capped: true, xomStepW: 800, xomNeedW: 800, capMinW: 170,
  });
  assert.strictEqual(r.powerW, 0);
  r = full({
    capped: true, xomStepW: 800, xomNeedW: 800, now: NOW + 30000, state: r.state,
  });
  assert.strictEqual(r.powerW, 800);
  r = full({
    capped: true, xomStepW: 800, xomNeedW: 800, now: NOW + 35000, batteryW: -300, state: r.state,
  });
  assert.strictEqual(r.powerW, 0, 'still discharging: an overshoot');
});

test('decide: zero on the meter takes export above the cap after 30 s, an idle battery at once', () => {
  const xom = (over) => full({
    mode: 'xom', xomStepW: 0, xomNeedW: 0, capMinW: 300, ...over,
  });
  const r = xom({});
  assert.strictEqual(r.powerW, 0);
  assert.strictEqual(xom({ now: NOW + 25000, state: r.state }).powerW, 0);
  assert.strictEqual(xom({ now: NOW + 30000, state: r.state }).powerW, 300);
  assert.strictEqual(xom({ now: NOW + 30000, batteryW: -500, state: r.state }).powerW, 0, 'still discharging');
});

test('decide: an idle battery takes export above the cap, as before', () => {
  assert.strictEqual(decide({ mode: 'idle', capMinW: 300 }), 300);
  assert.strictEqual(decide({ mode: 'idle', capMinW: -300 }), 0);
});

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exitCode = failed ? 1 : 0;
