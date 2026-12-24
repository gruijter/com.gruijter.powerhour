/* eslint-disable no-console */

'use strict';

// Standstill use (idleW) in the battery planners and how it is learned.
// Run: node test/cases/battery_standstill.js

const assert = require('assert');
const lp = require('../../lib/strategies/PrecisePlanner');
const light = require('../../lib/strategies/LightPlanner');
const ForcedPlan = require('../../lib/strategies/ForcedPlan');
const eff = require('../../lib/strategies/BatteryEfficiency');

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

const N = 96;
const HOUR = 3600000;
const T0 = Date.UTC(2026, 11, 23);
const planners = { light, LP: lp };
const speeds = {
  chargeSpeeds: [{ power: 3600, eff: 0.93 }, { power: 1800, eff: 0.96 }],
  dischargeSpeeds: [{ power: 3600, eff: 0.93 }, { power: 1800, eff: 0.96 }],
};
const flatNet = (deficitW) => Array.from({ length: N }, () => ({
  surplusW: 0, deficitW, usableSurplusW: 0, usableDeficitW: deficitW,
}));
const base = {
  priceInterval: 15, minPriceDelta: 0, batCapacity: 18, soc: 0, allowExport: false, ...speeds,
};
const chargedKwh = (plan) => Object.values(plan).reduce((a, s) => a + (Math.max(0, s.power) * s.duration) / 60000, 0);

// 04:00-05:00 slightly cheaper (not worth keeping for later), then a dear hour `waitH` later in which the home uses `peakW`.
const day = ({ waitH, peakW, extra }) => {
  const hourOf = (i) => Math.floor(i / 4);
  const dear = (i) => hourOf(i) === 5 + waitH;
  const prices = Array.from({ length: N }, (_, i) => 0.3 - (hourOf(i) === 4 ? 0.01 : 0) + (dear(i) ? extra : 0));
  const net = flatNet(0).map((n, i) => (dear(i) ? { ...n, deficitW: peakW, usableDeficitW: peakW } : n));
  return {
    ...base, prices, exportPrices: prices.map(() => 0), net,
  };
};

Object.entries(planners).forEach(([name, planner]) => {
  const small = day({ waitH: 6, peakW: 1000, extra: 0.02 });
  const large = day({ waitH: 2, peakW: 3300, extra: 0.1 });

  test(`${name}: 1 kWh with 6 h waiting is dropped`, () => {
    const without = chargedKwh(planner.plan(small));
    const withIdle = chargedKwh(planner.plan({ ...small, idleW: 200 }));
    console.log(`     charged ${without.toFixed(2)} -> ${withIdle.toFixed(2)} kWh`);
    assert.ok(without > 0.9, 'charges when standstill is free');
    assert.strictEqual(withIdle, 0);
  });

  test(`${name}: a dear hour 6 h later is served by a charge just before it`, () => {
    const o = day({ waitH: 6, peakW: 1000, extra: 0.1 });
    const early = (plan) => chargedKwh(Object.values(plan).slice(0, 40));
    assert.ok(early(planner.plan(o)) > 0.9, 'in the cheapest hour when standstill is free');
    const withIdle = planner.plan({ ...o, idleW: 200 });
    assert.strictEqual(early(withIdle), 0);
    assert.ok(chargedKwh(withIdle) > 0.8);
  });

  test(`${name}: a large charge with 2 h waiting stays`, () => {
    const withIdle = chargedKwh(planner.plan({ ...large, idleW: 200 }));
    console.log(`     charged ${withIdle.toFixed(2)} kWh`);
    assert.ok(withIdle > 3);
  });

  test(`${name}: no standstill use gives the same plan as before`, () => {
    assert.deepStrictEqual(planner.plan({ ...large, idleW: 0 }), planner.plan(large));
  });

  test(`${name}: 10 kWh with 2 h waiting stays`, () => {
    const prices = Array.from({ length: N }, (_, i) => {
      const h = Math.floor(i / 4);
      if (h >= 1 && h < 5) return 0.2;
      return h >= 7 && h < 11 ? 0.32 : 0.26;
    });
    const o = {
      ...base, prices, exportPrices: prices.map(() => 0), net: flatNet(3000), idleW: 200,
    };
    const kwh = chargedKwh(planner.plan(o));
    console.log(`     charged ${kwh.toFixed(2)} kWh`);
    assert.ok(kwh > 10);
  });

  test(`${name}: group with one standstill value plans without errors`, () => {
    const batteries = [{
      soc: 30, batCapacity: 18, idleW: 200, ...speeds,
    }, {
      soc: 0, batCapacity: 18, idleW: 0, ...speeds,
    }];
    const plans = planner.planEach({ ...large, batteries });
    assert.strictEqual(plans.length, 2);
    plans.forEach((p) => Object.values(p).forEach((s) => assert.ok(s.soc >= 0 && s.soc <= 100 && Number.isFinite(s.power))));
  });
});

test('light: tiny discharging does not dodge the standstill use', () => {
  const prices = Array.from({ length: N }, () => 0.3);
  const plan = light.plan({
    ...base, prices, exportPrices: prices.map(() => 0), net: flatNet(100), soc: 10, idleW: 200,
  });
  const outKwh = Object.values(plan).reduce((a, s) => a + (Math.max(0, -s.power) * s.duration) / 60000, 0);
  assert.ok(outKwh < 1, `${outKwh.toFixed(2)} kWh out of 1.8 stored`);
});

test('light: a small standstill use gives no trickle charging or part covering', () => {
  const hourly = [0.24, 0.25, 0.25, 0.27, 0.3, 0.33, 0.36, 0.35, 0.33, 0.3, 0.29, 0.28, 0.26, 0.25, 0.25, 0.25, 0.26, 0.28, 0.31, 0.32, 0.3, 0.29, 0.29, 0.28];
  const prices = Array.from({ length: N }, (_, i) => hourly[Math.floor(i / 4)] + (0.002 * Math.sin(i)));
  const plan = Object.values(light.plan({
    ...base, prices, exportPrices: prices.map((p) => p - 0.13), net: flatNet(1000), soc: 40, allowExport: true, idleW: 5,
  })).filter((s) => s.power);
  assert.ok(plan.length > 10);
  const small = plan.filter((s) => (s.power > 0 ? s.power < 1000 : s.power > -500));
  assert.ok(small.length <= 2, `${small.length} small slots: ${small.map((s) => s.power).join(' ')}`);
});

test('light: the planned SoC falls while waiting', () => {
  const prices = Array.from({ length: N }, (_, i) => (i >= 80 ? 0.6 : 0.2));
  const plan = light.plan({
    ...base, prices, exportPrices: prices.map(() => 0), net: flatNet(3000), soc: 80, allowGridCharge: false, idleW: 200,
  });
  const at = Object.values(plan).findIndex((s) => s.power !== 0);
  assert.ok(at > 8, `waits ${at} slots`);
  const lostPct = (100 * 0.2 * (at / 4)) / 18;
  assert.ok(Math.abs((80 - plan[at - 1].soc) - lostPct) <= 1, `SoC ${plan[at - 1].soc} after ${at} slots`);
});

test('forced rest: the SoC falls by the standstill use', () => {
  const o = {
    ...base, soc: 50, prices: Array.from({ length: N }, () => 0.3), idleW: 180,
  };
  const [{ endSoc }] = ForcedPlan.simulate(o, 'idle', 40);
  assert.ok(Math.abs(endSoc - 40) < 0.01, `end SoC ${endSoc}`);
});

const feed = (rows, floorPct = 0) => rows.reduce((state, [h, soc, outKwh]) => eff.onSoc(state, {
  now: T0 + (h * HOUR), soc, inKwh: 10, outKwh, capacityKwh: 18, floorPct,
}).state, null);

test('learned: a steady fall at standstill gives its power', () => {
  const rows = [[-0.1, 50, 4.99], ...Array.from({ length: 121 }, (_, i) => [i / 10, 50 - Math.floor(i / 10), 5])];
  const w = eff.standstillW(feed(rows));
  assert.ok(Math.abs(w - 180) <= 20, `${w} W`);
});

test('learned: a small fall after each discharge, then hours without use, is no large use', () => {
  const rows = [];
  let out = 5;
  for (let d = 0; d < 6; d += 1) {
    const t = d * 24;
    out += 1;
    const soc = 60 - (d * 6);
    rows.push([t, soc, out]);
    for (let m = 1; m <= 100; m += 1) rows.push([t + (m / 10), soc - (m >= 3 ? 1 : 0), out]);
  }
  const w = eff.standstillW(feed(rows));
  assert.ok(w <= 25, `${w} W`);
});

test('learned: sleeping at the reserve does not count', () => {
  const awake = Array.from({ length: 81 }, (_, i) => [i / 10, 30 - Math.floor(i / 10), 5]);
  const asleep = Array.from({ length: 400 }, (_, i) => [9 + (i / 10), 10, 6]);
  assert.strictEqual(eff.standstillW(feed([...awake, ...asleep], 10)), eff.standstillW(feed(awake, 10)));
});

// Battery with a true standstill use, discharge blocks and a meter that shows steps of `meterKwh`; SoC in whole %.
const learn = ({
  hours, dischargeW = () => 0, standstill = 0, capKwh = 10, meterKwh = 0.01, minutes = 1, floor = 0, gap = null, floorPct = 0, refill = null,
}) => {
  let state = null;
  let kwh = capKwh * 0.95;
  let out = 0;
  let inKwh = 0;
  for (let m = 0; m < hours * 60; m += 1) {
    const h = m / 60;
    const w = dischargeW(h);
    if (w > 0 && kwh > (capKwh * floor) / 100) {
      out += w / 60000;
      kwh -= w / 60000;
    } else if (kwh > (capKwh * floor) / 100) kwh -= standstill / 60000;
    if ((refill && refill(h)) || kwh < capKwh * 0.02) {
      inKwh += capKwh * 0.95 - kwh;
      kwh = capKwh * 0.95;
    }
    if (m % minutes === 0 && !(gap && h > gap[0] && h < gap[1])) {
      ({ state } = eff.onSoc(state, {
        now: T0 + (m * 60000),
        soc: Math.round((100 * kwh) / capKwh),
        inKwh: Math.floor(inKwh / meterKwh) * meterKwh,
        outKwh: Math.floor((out / meterKwh) + 1e-9) * meterKwh,
        capacityKwh: capKwh,
        floorPct,
      }));
    }
  }
  return state;
};

test('learned: discharging with coarse or late meters is no standstill use', () => {
  [[200, 0.1], [120, 0.1], [80, 0.1], [40, 0.1], [200, 0.01], [40, 0.01], [300, 1]].forEach(([w, meterKwh]) => {
    [1, 15, 60].forEach((minutes) => {
      const found = eff.standstillW(learn({
        hours: 240, dischargeW: () => w, meterKwh, minutes,
      }));
      assert.ok(found <= 10, `${w} W, steps of ${meterKwh} kWh, every ${minutes} min: ${found} W`);
    });
  });
});

test('learned: discharge blocks do not raise the standstill use found between them', () => {
  [0, 50, 150].forEach((standstill) => [1, 15].forEach((minutes) => [0.01, 0.1].forEach((meterKwh) => {
    const found = eff.standstillW(learn({
      hours: 480, standstill, meterKwh, minutes, dischargeW: (h) => (h % 24 >= 18 && h % 24 < 21 ? 1000 : 0),
    }));
    assert.ok(Math.abs(found - standstill) <= 15, `${standstill} W, steps of ${meterKwh} kWh, every ${minutes} min: ${found} W`);
  })));
});

test('learned: a gap without readings is no sample', () => {
  const state = learn({
    hours: 230, gap: [2, 215], standstill: 10, dischargeW: (h) => (h < 1 ? 500 : 0),
  });
  assert.ok(state.idle.h < 24, `${state.idle.h.toFixed(1)} h`);
});

test('learned: a SoC flipping between two values is no use', () => {
  let state = null;
  for (let i = 0; i < 96 * 5; i += 1) {
    ({ state } = eff.onSoc(state, {
      now: T0 + (i * 900000), soc: i ? 50 - (i % 2) : 20, inKwh: 10, outKwh: i ? 5 : 4.99, capacityKwh: 5,
    }));
  }
  assert.ok(state.idle.n >= 3, 'has samples');
  assert.strictEqual(eff.standstillW(state), 0);
});

test('learned: resting at the own minimum of the battery does not count', () => {
  const found = eff.standstillW(learn({
    hours: 24 * 14, standstill: 100, floor: 80, dischargeW: (h) => (h % 36 < 0.2 ? 500 : 0), refill: (h) => h % 36 === 0,
  }));
  assert.ok(Math.abs(found - 100) <= 15, `${found} W`);
});

test('learned: watts follow the learned capacity', () => {
  const state = eff.createState();
  state.idle = { dc: 1, h: 10, n: 5 };
  assert.strictEqual(eff.standstillW(state), 100);
  assert.strictEqual(eff.standstillW(state, 0.8), 80);
});

Object.entries(planners).forEach(([name, planner]) => test(`${name}: the export limit holds, with and without standstill use`, () => {
  const prices = Array.from({ length: N }, (_, i) => (i >= 72 && i < 84 ? 0.6 : 0.2));
  const net = flatNet(300).map((n) => ({ ...n, exportLimitW: 500 }));
  const outW = (o) => Math.max(...Object.values(planner.plan({
    ...base, prices, exportPrices: prices, soc: 80, allowExport: true, ...o,
  })).map((s) => -s.power));
  assert.ok(outW({ net: flatNet(300) }) > 3000, 'free export without a limit');
  [0, 5, 200].forEach((idleW) => {
    const w = outW({ net, idleW });
    assert.ok(w > 600 && w <= 801, `${idleW} W standstill: ${w} W out for 300 W home and 500 W export`);
  });
}));

Object.entries(planners).forEach(([name, planner]) => test(`${name}: solar above the export limit goes into the battery first`, () => {
  const sunny = (i) => i < 8 || (i >= 16 && i < 24);
  const prices = Array.from({ length: N }, (_, i) => (i >= 60 && i < 68 ? 0.5 : 0.3));
  const early = (exportLimitW) => {
    const plan = planner.plan({
      ...base,
      batCapacity: 4,
      prices,
      exportPrices: prices.map((p, i) => (i < 8 ? 0.2 : 0.1)),
      net: flatNet(0).map((n, i) => ({
        ...n,
        ...(sunny(i) ? { surplusW: 3000, usableSurplusW: 3000 } : {}),
        ...(i >= 60 && i < 68 ? { deficitW: 2000, usableDeficitW: 2000 } : {}),
        ...(i < 8 ? { exportLimitW } : {}),
      })),
      allowExport: true,
      allowGridCharge: false,
    });
    return chargedKwh(Object.values(plan).slice(0, 8));
  };
  assert.ok(early(null) < 0.5, `waits for the cheaper solar: ${early(null).toFixed(2)} kWh`);
  assert.ok(early(1000) > 3, `${early(1000).toFixed(2)} kWh`);
}));

test('LP: keeps its own plan when the light one is hardly cheaper', () => {
  [5, 7, 9, 11, 13].forEach((period) => {
    const prices = Array.from({ length: N }, (_, i) => 0.25 + (0.08 * Math.sin(i / period)));
    const o = {
      ...base, prices, exportPrices: prices.map((p) => p - 0.1), net: flatNet(600), soc: 40, batteries: null,
    };
    const own = [light.plan({ ...o, idleW: 5 })];
    const used = Object.values(own[0]).filter((s) => s.power < 0);
    used.slice(0, 4).forEach((s) => {
      s.power = Math.round(s.power * 0.97); // hardly dearer than the light plan
    });
    assert.ok(used.length > 4);
    assert.strictEqual(light.cheapest({ ...o, idleW: 5 }, own), own, `period ${period}`);
    const idle = [light.idlePlan(o)];
    assert.notStrictEqual(light.cheapest({ ...o, idleW: 5 }, idle), idle, 'a clearly dearer plan is replaced');
  });
});

test('LP: the planned SoC falls while waiting', () => {
  const prices = Array.from({ length: N }, (_, i) => (i >= 80 ? 0.6 : 0.2));
  const plan = lp.plan({
    ...base, prices, exportPrices: prices.map(() => 0), net: flatNet(3000), soc: 80, allowGridCharge: false, idleW: 20,
  });
  const at = Object.values(plan).findIndex((s) => s.power !== 0);
  assert.ok(at > 8, `waits ${at} slots`);
  assert.ok(Math.abs((80 - plan[at - 1].soc) - ((100 * 0.02 * (at / 4)) / 18)) <= 1, `SoC ${plan[at - 1].soc} after ${at} slots`);
});

test('forced: a full battery is topped up, no charge and rest in turns', () => {
  ['charge', 'hold'].forEach((mode) => {
    const [{ slots }] = ForcedPlan.simulate({
      ...base, soc: 99, prices: Array.from({ length: N }, () => 0.3), net: flatNet(0).map((n) => ({ ...n, usableSurplusW: 3000 })), idleW: 180,
    }, mode, 40);
    const charging = Object.values(slots).filter((s) => s.power > 0).length;
    assert.strictEqual(charging, 1, `${mode}: ${charging} slots`);
    assert.strictEqual(slots[39].soc, 100);
  });
});

test('learned: too little data or an old state counts as 0', () => {
  assert.strictEqual(eff.standstillW(null), 0);
  assert.strictEqual(eff.standstillW(feed([[0, 50, 5], [1.5, 49, 5]])), 0);
  const old = eff.createState();
  delete old.idleV;
  old.idle = { dc: 5, h: 20, n: 10 };
  assert.strictEqual(eff.standstillW(old), 0);
});

if (failed) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log('\nall ok');
