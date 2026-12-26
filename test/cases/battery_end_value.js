/* eslint-disable no-console, max-classes-per-file */

'use strict';

// lib/strategies/EndValue.js: price for energy left after the 48 h plan. Run: node test/cases/battery_end_value.js

const assert = require('assert');
const EndValue = require('../../lib/strategies/EndValue');
const lp = require('../../lib/strategies/PrecisePlanner');
const light = require('../../lib/strategies/LightPlanner');
const PriceCalculator = require('../../lib/PriceCalculator');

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

const bat = {
  capKwh: 5, chargeW: 2200, dischargeW: 1700, chargeEff: 0.92, dischargeEff: 0.93, cycleCost: 0.1,
};
const days = (priceOf, extra = () => ({})) => Array.from({ length: 72 }, (_, k) => {
  const h = k % 24;
  const price = priceOf(h, Math.floor(k / 24));
  return {
    price, exportPrice: price - 0.02, day: Math.floor(k / 24), surplusW: 0, deficitW: 400, ...extra(h),
  };
});
const evening = (h) => h >= 17 && h < 21;
const night = (h) => h >= 1 && h < 6;

test('a dear peak that a cheap night can refill is worth the refill, not the peak', () => {
  const dearNight = EndValue.endPrice({ ...bat, hours: days((h) => (evening(h) ? 0.6 : 0.4)) });
  const cheapNight = EndValue.endPrice({ ...bat, hours: days((h) => (evening(h) ? 0.6 : (night(h) && 0.1) || 0.4)) });
  assert.ok(dearNight > 0.5, `dear ${dearNight}`);
  assert.ok(cheapNight < 0.3, `cheap ${cheapNight}`);
});

test('solar refills at the export price', () => {
  const price = (h) => (evening(h) ? 0.5 : 0.3);
  const without = EndValue.endPrice({ ...bat, hours: days(price) });
  const sun = EndValue.endPrice({ ...bat, hours: days(price, (h) => (h >= 10 && h < 15 ? { surplusW: 3000, deficitW: 0, exportPrice: 0.04 } : {})) });
  assert.ok(sun < without - 0.1, `${sun} vs ${without}`);
});

test('too few hours or no battery: no price', () => {
  assert.strictEqual(EndValue.endPrice({ ...bat, hours: days(() => 0.3).slice(0, 23) }), null);
  assert.strictEqual(EndValue.endPrice({ ...bat, capKwh: 0, hours: days(() => 0.3) }), null);
  assert.ok(Number.isFinite(EndValue.endPrice({ ...bat, hours: days(() => -0.1) })), 'negative prices');
});

const N = 192;
const weekend = {
  prices: Array.from({ length: N }, (_, i) => {
    const h = Math.floor(i / 4) % 24;
    return night(h) ? 0.135 : 0.22;
  }),
  priceInterval: 15,
  minPriceDelta: 0.03,
  wearCost: 0.07,
  soc: 0,
  batCapacity: 5,
  chargeSpeeds: [{ power: 2200, eff: 0.9 }, { power: 1400, eff: 0.92 }],
  dischargeSpeeds: [{ power: 1700, eff: 0.92 }, { power: 1400, eff: 0.93 }],
  net: Array.from({ length: N }, () => ({
    surplusW: 0, deficitW: 400, usableSurplusW: 0, usableDeficitW: 400,
  })),
};
const endSoc = (plan) => plan[N - 1].soc;
[['LP', lp], ['light', light]].forEach(([name, planner]) => {
  test(`${name}: cheap weekend charges for a dear week only with the end price`, () => {
    assert.ok(endSoc(planner.plan(weekend)) <= 5, 'without: empty');
    assert.ok(endSoc(planner.plan({ ...weekend, endPrice: 0.3 })) >= 95, 'with: full');
    assert.ok(endSoc(planner.plan({ ...weekend, endPrice: 0.15 })) <= 5, 'low end price: empty');
  });
  test(`${name}: self-consumption ignores it`, () => {
    const o = {
      ...weekend, minimizeGrid: true, allowGridCharge: false, allowExport: false,
    };
    assert.deepStrictEqual(planner.plan({ ...o, endPrice: 0.3 }), planner.plan(o));
  });
});

test('price device: hourly outlook with markups from the forecast', () => {
  const Module = require('module'); // eslint-disable-line global-require
  const load = Module._load;
  Module._load = (id, ...rest) => (id === 'homey' ? { Device: class {}, Driver: class {} } : load(id, ...rest));
  const Price = require('../../lib/genericDeviceDrivers/generic_price_device'); // eslint-disable-line global-require
  Module._load = load;
  const dev = { markupPrices: (l) => PriceCalculator.calculateMarkupPrices(l, { exchangeRate: 1, fixedMarkup: 0.1 }, 'UTC') };
  const last = Date.UTC(2026, 11, 27, 22);
  const forecast = Array.from({ length: 7 * 96 }, (_, i) => ({ time: new Date(last - 3600000 + (i * 900000)), price: 100 }));
  Price.prototype.setPriceOutlook.call(dev, forecast, last);
  assert.strictEqual(dev.priceOutlook.size, 120);
  assert.ok(!dev.priceOutlook.has(last));
  assert.deepStrictEqual(dev.priceOutlook.get(last + 3600000), [0.2, 0.1]);
});

if (failed) {
  console.log(`\n${failed} failed`);
  process.exitCode = 1;
}
