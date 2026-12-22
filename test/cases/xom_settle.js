/* eslint-disable no-console */

'use strict';

// Zero on the meter (no max. export): with a fast grid meter a rise waits for the previous one to show, then
// goes to the target at once. Closed loop of fuse_guard_sim.js. Run: node test/cases/xom_settle.js

const assert = require('assert');
const { build, run } = require('./fuse_guard_sim');
const BatDriver = require('../../drivers/battery/driver');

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

const slow = { deadS: 8, tauS: 2, reportS: 5 };
const fast = { deadS: 2, tauS: 3, reportS: 1 };
const sim = async (plant, over) => {
  const s = build({
    block: 'xom', mode: 'xom', plant, batterySettings: { minDischargeW: 140, minChargeW: 160 },
  });
  return run(s, { seconds: 300, p1EveryS: 5, ...over });
};

(async () => {
  for (const [name, plant] of [['slow', slow], ['fast', fast]]) {
    const step = await sim(plant, { loadW: (s) => (s < 120 ? 1000 : 3000) });
    test(`${name} batteries: a jump in use is covered without overshoot`, () => {
      assert.ok(step.maxExportW <= 60, `export ${step.maxExportW}`);
      assert.ok(step.trace.slice(170).every((x) => Math.abs(x.gridW) <= 60), 'not on zero 50 s after the jump');
    });
    const steady = await sim(plant, { loadW: () => 600 });
    test(`${name} batteries: a steady use gives a steady power, no hunting`, () => {
      const powers = steady.trace.slice(150).map((x) => Math.round(x.batW));
      assert.ok(Math.max(...powers) - Math.min(...powers) <= 2, `${Math.min(...powers)} .. ${Math.max(...powers)}`);
    });
    const drop = await sim(plant, { loadW: (s) => (s < 120 ? 3600 : 400) });
    test(`${name} batteries: after a drop in use the power stops at the home use, not below it`, () => {
      const after = drop.trace.slice(122);
      assert.ok(Math.max(...after.map((x) => x.gridW)) <= 80, `import ${Math.max(...after.map((x) => x.gridW))}`);
      assert.ok(after.slice(25).every((x) => Math.abs(x.gridW) <= 60), 'not on zero 27 s after the drop');
      assert.ok(after.every((x) => x.batW <= 0), 'charged');
    });
    const spike = await sim(plant, { loadW: (s) => 500 + (s >= 100 && s < 112 ? 2200 : 0) });
    test(`${name} batteries: a short spike stays on the grid`, () => {
      assert.ok(spike.trace.every((x) => x.batW > -600), 'followed the spike');
      assert.ok(spike.maxExportW <= 60, `export ${spike.maxExportW}`);
    });
  }
  test('only with a grid meter that reports at least every 20 s', () => {
    const at = (gridIntervalMs) => BatDriver.prototype.fastGrid({ gridIntervalMs });
    assert.deepStrictEqual([at(1000), at(10000), at(20000), at(60000), at(null), at(undefined)], [true, true, true, false, false, false]);
    assert.strictEqual(BatDriver.prototype.fastGrid(null), false);
  });
  console.log(failed ? `\n${failed} failed` : '\nall passed');
  process.exitCode = failed ? 1 : 0;
})().catch((err) => {
  console.log(err);
  process.exitCode = 1;
});
