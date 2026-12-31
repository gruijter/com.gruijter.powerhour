/* eslint-disable no-console */

'use strict';

// Few starts: joined charge blocks and a running battery that keeps its turn. Run: node test/cases/battery_calm_plan.js

const assert = require('assert');
const BatterySplit = require('../../lib/strategies/BatterySplit');
const BatteryTaper = require('../../lib/strategies/BatteryTaper');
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

const slot = (power, price, soc, extra = {}) => ({
  power, duration: power ? 15 : 0, soc, price, exportPrice: price, block: power ? 'charge' : 'hold', ...(power ? {} : { quiet: true }), ...extra,
});
const home = {
  surplusW: 0, deficitW: 300, usableSurplusW: 0, usableDeficitW: 300,
};
// Charge in 1-2 and 7, gap of 4 quarters (too long for bridgeGaps)
const make = (price = 0.101) => {
  const st = {};
  [0, 1000, 1000, 0, 0, 0, 0, 800, 0, 0].forEach((w, t) => {
    st[t] = slot(w, w ? 0.1 : price, [10, 15, 20, 20, 20, 20, 20, 24, 24, 24][t]);
  });
  return st;
};
const join = (list, extra = {}) => light.joinCharges(list, { priceInterval: 15, netAt: () => home, ...extra });
const charging = (st) => Object.keys(st).map(Number).filter((t) => st[t].power > 0);
const kwhOf = (st, startMinute = 0) => Object.keys(st).reduce((a, t) => a + ((st[t].power * (t === '0' ? 15 - startMinute : 15)) / 60000), 0);

test('separate blocks become one', () => {
  const before = make();
  const kwh = kwhOf(before);
  const [st] = join([before]);
  assert.deepStrictEqual(charging(st), [1, 2, 3]);
  assert.ok(Math.abs(kwhOf(st) - kwh) < 1e-9, 'same energy');
  assert.deepStrictEqual([2, 3, 7, 9].map((t) => st[t].soc), [20, 24, 24, 24]);
  assert.strictEqual(st[7].block, 'hold');
  assert.strictEqual(st[7].duration, 0);
  assert.strictEqual(st[3].quiet, undefined);
  assert.strictEqual(st[3].price, 0.101, 'price stays with its quarter');
});

test('a dear gap stays', () => {
  assert.deepStrictEqual(charging(join([make(0.12)])[0]), [1, 2, 7]);
});

test('the earlier block moves later when that is cheaper', () => {
  const st = make();
  [3, 4].forEach((t) => {
    st[t].price = 0.2;
  });
  assert.deepStrictEqual(charging(join([st])[0]), [5, 6, 7]);
});

test('a longer gap than 3 hours stays', () => {
  const st = {};
  for (let t = 0; t < 20; t += 1) st[t] = slot([1, 16].includes(t) ? 1000 : 0, 0.1, 10);
  assert.deepStrictEqual(charging(join([st])[0]), [1, 16]);
});

test('solar surplus, discharge or a reached import limit in between: not moved', () => {
  assert.deepStrictEqual(charging(join([make()], { netAt: (t) => (t === 5 ? { ...home, surplusW: 900, usableSurplusW: 900 } : home) })[0]), [1, 2, 7]);
  const st = make();
  st[4] = { ...slot(-500, 0.101, 18), block: 'xom' };
  assert.deepStrictEqual(charging(join([st])[0]), [1, 2, 7]);
  assert.deepStrictEqual(charging(join([make()], { netAt: (t) => ({ ...home, limitW: [3, 4, 5, 6].includes(t) ? 900 : 2000 }) })[0]), [1, 2, 7]);
});

test('import limit with room: moved, the other battery counts too', () => {
  const netAt = () => ({ ...home, limitW: 2000 });
  assert.deepStrictEqual(charging(join([make()], { netAt })[0]), [1, 2, 3]);
  const other = {};
  for (let t = 0; t < 10; t += 1) other[t] = slot([3, 4, 5, 6].includes(t) ? 1500 : 0, 0.1, 50);
  assert.deepStrictEqual(charging(join([make(), other], { netAt })[0]), [1, 2, 7]);
});

test('calibration targets: not moved', () => {
  assert.deepStrictEqual(charging(join([make()], { bounded: [true] })[0]), [1, 2, 7]);
});

test('already charging: goes on instead of a stop now', () => {
  const st = () => {
    const s = {};
    [0, 0, 0, 1000, 1000, 0].forEach((w, t) => {
      s[t] = slot(w, w ? 0.1 : 0.101, [20, 20, 20, 25, 30, 30][t]);
    });
    return s;
  };
  assert.deepStrictEqual(charging(join([st()])[0]), [3, 4], 'not charging: waits');
  assert.deepStrictEqual(charging(join([st()], { running: [1] })[0]), [0, 1]);
  const [part] = join([st()], { running: [1], startMinute: 5 });
  assert.deepStrictEqual(charging(part), [0, 1, 2]);
  assert.strictEqual(part[0].duration, 10);
  assert.ok(Math.abs(kwhOf(part, 5) - 0.5) < 0.001, `energy ${kwhOf(part, 5)}`);
  assert.strictEqual(part[5].soc, 30);
});

const HOURS = [0.130, 0.135, 0.131, 0.130, 0.132, 0.132, 0.133, 0.153, 0.215, 0.243, 0.252, 0.252, 0.249, 0.264, 0.276, 0.285, 0.297, 0.303, 0.300, 0.292, 0.278, 0.265, 0.261, 0.235];
const N = 192;
const HORIZON = Array.from({ length: 2 * N }, (_, i) => HOURS[Math.floor(i / 4) % 24] + (0.0015 * Math.sin(i * 7.3)));
const netOf = (i) => {
  const h = Math.floor(i / 4) % 24;
  const w = h >= 16 && h < 22 ? 1200 : 350;
  return {
    surplusW: 0, deficitW: w, usableSurplusW: 0, usableDeficitW: w,
  };
};
const speeds = {
  chargeSpeeds: [{ power: 2200, eff: 0.9 }, { power: 1300, eff: 0.94 }], dischargeSpeeds: [{ power: 1700, eff: 0.92 }, { power: 1200, eff: 0.95 }],
};
const { chargeLimit } = BatteryTaper.planLimits({ charge: { k: 60, n: 50 }, discharge: null }, { capKwh: 5 });

// Replans every quarter from the reached SoC, as the app does
const night = (planner, extra, keep) => {
  let soc = 43;
  let running = 0;
  let starts = 0;
  let cost = 0;
  let bought = 0;
  for (let q = 0; q < 32; q += 1) {
    const p = planner.plan({
      priceInterval: 15,
      minPriceDelta: 0.02,
      wearCost: 0.03,
      batCapacity: 5,
      soc,
      startMinute: 0,
      prices: HORIZON.slice(q, q + N),
      exportPrices: HORIZON.slice(q, q + N).map((x) => x - 0.01),
      net: Array.from({ length: N }, (_, i) => netOf(q + i)),
      ...speeds,
      ...extra,
      running: keep ? running : 0,
    })[0];
    if (p.power > 0 && running <= 0) starts += 1;
    running = Math.sign(p.power);
    const kwh = p.power / 4000;
    cost += kwh * HORIZON[q];
    bought += kwh;
    soc = Math.min(100, soc + ((100 * kwh * (p.power > 1300 ? 0.9 : 0.94)) / 5));
  }
  return { soc, starts, price: cost / bought };
};

[['light', light], ['LP', lp]].forEach(([name, planner]) => [['', {}], [', taper', { chargeLimit }]].forEach(([label, extra]) => {
  test(`${name}${label}: few charge starts a night, replanned every quarter`, () => {
    const r = night(planner, extra, true);
    const loose = night(planner, extra, false);
    console.log(`     starts ${loose.starts} -> ${r.starts}, price ${loose.price.toFixed(4)} -> ${r.price.toFixed(4)}, soc ${r.soc.toFixed(0)}`);
    assert.ok(r.starts <= 2 && r.starts <= loose.starts);
    assert.ok(r.price <= loose.price * 1.03);
    assert.ok(r.soc >= 97, `soc ${r.soc}`);
  });
}));

const bat = (cycles, active, extra = {}) => ({
  socPct: 60, speed: { power: 1300, eff: 0.93 }, maxW: 2200, active, costClass: 0, cycles, capKwh: 5, ...extra,
});
const first = (list, charging2 = false) => BatterySplit.split(list, 500, charging2).findIndex((w) => w > 1);

test('split: the running battery keeps its turn until the other is clearly less used', () => {
  assert.strictEqual(first([bat(0.51, true), bat(0.49, false)]), 0);
  assert.strictEqual(first([bat(0.51, false), bat(0.49, true)]), 1);
  assert.strictEqual(first([bat(1.02, true), bat(0.49, false)]), 1);
  assert.strictEqual(first([bat(0.51, true), bat(0.49, false)], true), 0, 'charging too');
});

test('split: the running battery is relieved once its level is too far behind', () => {
  assert.strictEqual(first([bat(0, true, { socPct: 45 }), bat(0, false)]), 1);
});

test('split: a cheaper battery still goes first; nobody running: least used', () => {
  assert.strictEqual(first([bat(0, true, { costClass: 1 }), bat(0, false)]), 1);
  assert.strictEqual(first([bat(0.51, false), bat(0.49, false)]), 1);
});

const turnsOf = (planner, keep) => {
  const state = [{ soc: 90, cycles: 0.48, running: -1 }, { soc: 90, cycles: 0.49, running: 0 }];
  const peak = Array.from({ length: 96 }, (_, i) => (i < 12 ? 0.35 : 0.15));
  const net = peak.map(() => ({
    surplusW: 0, deficitW: 600, usableSurplusW: 0, usableDeficitW: 600,
  }));
  const turns = [];
  for (let q = 0; q < 8; q += 1) {
    const plans = planner.planEach({
      priceInterval: 15,
      minPriceDelta: 0.02,
      wearCost: 0.03,
      startMinute: 0,
      allowExport: false,
      prices: peak.slice(q),
      net: net.slice(q),
      batteries: state.map((s) => ({
        batCapacity: 5, ...speeds, wear: 0.03, soc: s.soc, cycles: s.cycles, running: keep ? s.running : 0,
      })),
    });
    state.forEach((s, i) => {
      const { power, soc } = plans[i][0];
      s.running = Math.sign(power);
      s.cycles += Math.abs(s.soc - soc) / 200;
      s.soc = soc;
    });
    turns.push(state.map((s) => (s.running < 0 ? 'd' : '-')).join(''));
  }
  return turns;
};

[['light', light], ['LP', lp]].forEach(([name, planner]) => test(`${name}: replans do not swap the batteries, only a level difference does`, () => {
  const turns = turnsOf(planner, true);
  console.log(`     ${turnsOf(planner, false).join(' ')} -> ${turns.join(' ')}`);
  assert.deepStrictEqual(turns.slice(0, 4), ['d-', 'd-', 'd-', 'd-']);
  assert.ok(turns.filter((v, i) => i > 0 && v !== turns[i - 1]).length <= 1, turns.join(' '));
}));

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exitCode = failed ? 1 : 0;
