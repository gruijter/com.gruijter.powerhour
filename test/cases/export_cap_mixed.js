/* eslint-disable no-console */

'use strict';

// Max. export with batteries in different blocks (controlTick closed loop, plants of fuse_guard_sim.js).
// Run: node test/cases/export_cap_mixed.js

const assert = require('assert');
const BatteryControl = require('../../lib/strategies/BatteryControl');
const { build, run } = require('./fuse_guard_sim');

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
const sim = (preps, settings = {}, over = {}) => {
  const s = build({
    block: 'discharge',
    mode: 'discharge',
    batteries: preps.length,
    plant: slow,
    gridSettings: { exportLimit: true, maxExportW: 0 },
    batterySettings: { minDischargeW: 140, minChargeW: 160, ...settings },
    ...over,
  });
  preps.forEach((prep, i) => {
    s.bats[i].controlPrepare = async () => ({
      mode: prep.block, slot: null, noCharge: false, refill: false, ...prep,
    });
  });
  return s;
};
const go = (s, over) => run(s, { seconds: 250, p1EveryS: 5, ...over });
const surplus = { loadW: () => 300, solarW: () => 1800 };
const actual = (s) => s.batPlants.map((p) => Math.round(p.actW));
const onZero = (st, from = 150) => assert.ok(st.trace.slice(from).every((x) => Math.abs(x.gridW) <= 60), `grid ${st.trace.at(-1).gridW}`);

(async () => {
  for (const block of ['xom', 'hold']) {
    const s = sim([{ block: 'discharge' }, { block }]);
    const st = await go(s, surplus);
    test(`discharge next to ${block}: the solar surplus is charged once`, () => {
      onZero(st);
      assert.strictEqual(actual(s)[0], 0);
    });
  }
  for (const [soc, stuck] of [[4, []], [0, [0]]]) {
    const s = sim([{ block: 'discharge', mode: 'smart', calibrate: 'empty' }, { block: 'xom' }], {}, { stuck });
    s.bats[0].soc = soc;
    s.bats[0].reservePct = () => 0;
    const st = await go(s, { loadW: () => 600 });
    test(`calibration at ${soc} %: asked to discharge, the home use stays covered`, () => {
      onZero(st);
      assert.ok(s.batPlants[0].writes.at(-1) <= -200, s.batPlants[0].writes.join(','));
      assert.ok(st.maxExportW <= 100, `export ${st.maxExportW}`);
    });
  }
  {
    const s = sim([{ block: 'discharge' }], { fuseProtection: false });
    const st = await go(s, { loadW: () => 300, p1Down: (t) => t > 100 });
    test('silent grid meter without fuse protection: the max. export still holds', () => {
      assert.ok(st.maxExportW <= 60, `export ${st.maxExportW}`);
    });
  }
  {
    const slot = { block: 'discharge', soc: 47.6, endMs: Date.now() + 3600000 };
    const s = sim([{ block: 'discharge', mode: 'smart', slot }, { block: 'xom' }]);
    const st = await go(s, { loadW: () => 250 });
    test('planned power below the minimum: zero on the meter covers the use', () => {
      onZero(st);
      const [planned, xom] = actual(s);
      assert.ok(planned === 0 && Math.abs(xom + 250) <= 20, `${planned}, ${xom}`);
    });
  }
  {
    const slot = {
      block: 'discharge', soc: 40, endMs: Date.now() + 3600000, noCharge: true,
    };
    const s = sim([{
      block: 'discharge', mode: 'smart', slot, noCharge: true,
    }]);
    const st = await go(s, surplus);
    test('surplus above the max. export is charged, also in a noCharge slot', () => onZero(st));
  }
  {
    const s = sim([{ block: 'xom' }, { block: 'xom' }]);
    s.bats.forEach((b, i) => {
      b.pricesNextHours = [0.25];
      b.use = { cycles: i ? 1 : 100 };
    });
    await go(s, { loadW: () => 600 });
    test('live split: the least used battery first', () => {
      const [worn, fresh] = actual(s);
      assert.ok(worn === 0 && fresh < -500, `${worn}, ${fresh}`);
    });
  }
  {
    const s = sim([{ block: 'xom', homeCapW: 60 }, { block: 'xom', homeCapW: 400 }]);
    s.bats.forEach((b, i) => {
      b.pricesNextHours = [0.25];
      b.use = { cycles: i ? 100 : 1 };
    });
    await go(s, { loadW: () => 400 });
    test('part cover below the minimum: that battery rests, the other one covers the use', () => {
      const [low, other] = actual(s);
      assert.ok(low === 0 && Math.abs(other + 400) <= 20, `${low}, ${other}`);
      assert.ok(s.batPlants[0].writes.every((w) => w === 0 || w <= -140), s.batPlants[0].writes.join(','));
    });
  }
  test('pendingErrW: a meter exactly on the target stays on the target', () => {
    const now = 1e12;
    assert.strictEqual(BatteryControl.pendingErrW([{ tm: now, w: 1300 }], { errW: 0, now }), 0);
  });
  console.log(failed ? `\n${failed} failed` : '\nall passed');
  process.exitCode = failed ? 1 : 0;
})().catch((err) => {
  console.log(err);
  process.exitCode = 1;
});
