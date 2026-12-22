/* eslint-disable no-console */

'use strict';

// Unit cases for lib/strategies/ExportCap.js and the cap in BatteryControl.decide(). The closed loop is in
// fuse_guard_sim.js (22). Run: node test/cases/export_cap.js

const assert = require('assert');
const ExportCap = require('../../lib/strategies/ExportCap');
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

const bat = (id, nowW = 0, minW = 140, maxW = 1650) => ({
  id, nowW, minW, maxW,
});
const split = (w, bats) => Object.fromEntries([...ExportCap.allocate(w, bats)].map(([id, v]) => [id, Math.round(v)]));

test('allocate: as many batteries as stay above their minimum, the running one first', () => {
  assert.deepStrictEqual(split(200, [bat('a'), bat('b')]), { a: 200 });
  assert.deepStrictEqual(split(200, [bat('a'), bat('b', 180)]), { b: 200 });
  assert.deepStrictEqual(split(1000, [bat('a'), bat('b')]), { a: 500, b: 500 });
  assert.deepStrictEqual(split(100, [bat('a'), bat('b')]), {});
  assert.deepStrictEqual(split(9000, [bat('a'), bat('b')]), { a: 1650, b: 1650 });
  assert.deepStrictEqual(split(300, [bat('a', 290), bat('b')]), { a: 300 }, 'a second one only well above the minimum');
  assert.deepStrictEqual(split(300, [bat('a', 150), bat('b', 150)]), { a: 150, b: 150 }, 'both running: stay');
});

test('step: up only after the last change had time to work, down at once after a rise', () => {
  const now = 1e12;
  const up = ExportCap.step(null, { now, roomW: 400 });
  assert.strictEqual(up.allowedW, 400);
  const st = ExportCap.commit(up, { now, beforeW: 0, afterW: 400 });
  assert.strictEqual(ExportCap.step(st, { now: now + 5000, roomW: 400, dischargeW: 400 }).allowedW, 400);
  assert.strictEqual(ExportCap.step(st, { now: now + ExportCap.SETTLE_MS, roomW: 100, dischargeW: 400 }).allowedW, 500);
  const down = ExportCap.step(st, { now: now + 5000, roomW: -150, dischargeW: 400 });
  assert.strictEqual(down.allowedW, 250);
  const after = ExportCap.commit(down, { now: now + 5000, beforeW: 400, afterW: 250 });
  assert.strictEqual(ExportCap.step(after, { now: now + 10000, roomW: -150, dischargeW: 250 }).allowedW, 250, 'same export: not twice');
  assert.strictEqual(ExportCap.step(after, { now: now + 10000, roomW: -500, dischargeW: 250 }).allowedW, 0, 'more export: down again');
});

test('step: surplus after 30 s of export without discharge, kept while charging', () => {
  let st = null;
  const at = (s, roomW, chargeW = 0) => {
    st = ExportCap.step(st, { now: 1e12 + s * 1000, roomW, chargeW });
    return st.surplus;
  };
  assert.deepStrictEqual([at(0, -800), at(25, -800), at(30, -800), at(35, -800, 800), at(50, 0, 800), at(55, 300, 100)],
    [false, false, true, true, true, false]);
});

const decide = (over) => BatteryControl.decide({
  mode: 'discharge', slot: null, now: 1e12, gridW: 0, batteryW: 0, socPct: 60, capacityKwh: 5, maxChargeW: 2200, maxDischargeW: 1650, minDischargeW: 140, minSocPct: 10, ...over,
}).powerW;

test('decide: discharge up to the cap share, 0 below the minimum, no charging on an overshoot', () => {
  assert.strictEqual(decide({}), -1650);
  assert.strictEqual(decide({ capMinW: 170, cap: { maxDischargeW: 200, surplus: false } }), -200);
  assert.strictEqual(decide({ capMinW: 170, cap: { maxDischargeW: 100, surplus: false } }), 0);
  assert.strictEqual(decide({ capMinW: 170, cap: { maxDischargeW: 0, surplus: true } }), 170);
  assert.strictEqual(decide({ capMinW: 170, cap: { maxDischargeW: 200, surplus: false }, minW: 50 }), 50, 'the fuse keeps priority');
});

test('decide: an idle battery takes export above the cap, as before', () => {
  assert.strictEqual(decide({ mode: 'idle', capMinW: 300 }), 300);
  assert.strictEqual(decide({ mode: 'idle', capMinW: -300 }), 0);
});

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exitCode = failed ? 1 : 0;
