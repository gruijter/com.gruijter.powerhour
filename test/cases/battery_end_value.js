/* eslint-disable no-console, max-classes-per-file */

'use strict';

// lib/strategies/EndValue.js: price for energy left after the 48 h plan. Run: node test/cases/battery_end_value.js

const assert = require('assert');
const EndValue = require('../../lib/strategies/EndValue');
const lp = require('../../lib/strategies/PrecisePlanner');
const light = require('../../lib/strategies/LightPlanner');
const Control = require('../../lib/strategies/BatteryControl');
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

test('fixed tariff: later is worth less than now', () => {
  const v = EndValue.endPrice({ ...bat, hours: days(() => 0.3) });
  assert.ok((v * bat.dischargeEff) - 0.05 < (0.3 - 0.05) * bat.dischargeEff, `${v}`);
});

test('large battery, little home use: worth what the home uses in the days after, not diluted', () => {
  const o = { ...bat, cycleCost: 0.02 };
  const flat = (capKwh, extra = {}) => EndValue.endPrice({
    ...o, capKwh, hours: days(() => 0.3), allowExport: false, ...extra,
  });
  assert.ok(Math.abs(flat(20) - flat(5)) < 0.005, `${flat(20)} vs ${flat(5)}`);
  const lowExport = { hours: days(() => 0.3, () => ({ exportPrice: 0.04 })), allowExport: true };
  assert.ok(Math.abs(flat(20, lowExport) - flat(5)) < 0.005, `low export ${flat(20, lowExport)}`);
  const tou = days((h) => (evening(h) ? 0.45 : (h < 7 && 0.2) || 0.3));
  const v = EndValue.endPrice({
    ...o, capKwh: 20, hours: tou, allowExport: false,
  });
  assert.ok(v > 0.22 && v < 0.33, `${v}`);
});

test('no battery export: only the home counts', () => {
  const price = (h) => (evening(h) ? 0.6 : 0.25);
  const all = EndValue.endPrice({ ...bat, hours: days(price) });
  const home = EndValue.endPrice({ ...bat, hours: days(price), allowExport: false });
  assert.ok(home < all - 0.02, `${home} vs ${all}`);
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

const sunny = Array.from({ length: N }, (_, i) => {
  const h = Math.floor(i / 4) % 24;
  const w = h >= 11 && h < 15 ? -1500 : 400;
  return {
    surplusW: Math.max(0, -w), deficitW: Math.max(0, w), usableSurplusW: Math.max(0, -w), usableDeficitW: Math.max(0, w),
  };
});
const dynamic = Array.from({ length: N }, (_, i) => {
  const h = Math.floor(i / 4) % 24;
  if (night(h)) return 0.1;
  return evening(h) ? 0.45 : 0.3;
});
const topUp = Control.planOptionsFor('self_consumption', true);
const kwh = (plan, fn) => Object.values(plan).reduce((a, s, i) => a + (fn(s.power, i) / 4000), 0);
[['LP', lp], ['light', light]].forEach(([name, planner]) => {
  test(`${name}: self-use with top-up stores the sun even where export pays more, never exports, buys cheap hours`, () => {
    const o = {
      ...weekend, ...topUp, prices: dynamic, exportPrices: dynamic.map((p) => p + 0.2), net: sunny,
    };
    const plan = planner.plan(o);
    const stored = kwh(plan, (w, i) => Math.min(Math.max(0, w), sunny[i].surplusW));
    assert.ok(stored >= 0.9 * 10, `stored ${stored} of 12 kWh in 5 kWh a day`);
    assert.ok(kwh(plan, (w, i) => Math.max(0, -w - sunny[i].deficitW)) < 0.05, 'no battery export');
    const dark = planner.plan({ ...o, net: weekend.net });
    assert.ok(kwh(dark, (w) => Math.max(0, w)) > 3, 'top-up from the grid');
    const without = planner.plan({
      ...o, net: weekend.net, ...Control.planOptionsFor('self_consumption'), solarFirst: false,
    });
    assert.strictEqual(kwh(without, (w) => Math.max(0, w)), 0, 'off: no grid charge');
  });
  test(`${name}: fixed tariff, end price: the battery still feeds the home`, () => {
    const prices = new Array(N).fill(0.3);
    const endPrice = EndValue.endPrice({ ...bat, hours: days(() => 0.3), allowExport: false });
    const plan = planner.plan({
      ...weekend, ...topUp, prices, exportPrices: prices.map(() => 0.05), soc: 50, endPrice,
    });
    assert.ok(endSoc(plan) <= 5, `${endSoc(plan)}`);
  });
});

test('control: energy bought for later is kept, idle still follows the meter', () => {
  const slot = (block, extra = {}) => ({ block, soc: 50, ...extra });
  const on = (s) => Control.blockFor('self_consumption', s, null, true).block;
  assert.strictEqual(on(slot('hold', { quiet: true })), 'hold');
  assert.strictEqual(on(slot('idle')), 'xom');
  assert.strictEqual(on(slot('charge')), 'charge');
  assert.strictEqual(on(null), 'xom');
  assert.strictEqual(Control.blockFor('self_consumption', slot('hold', { quiet: true })).block, 'xom', 'off: as before');
  assert.ok(Control.refillsReserve('self_consumption', true));
  assert.deepStrictEqual(Control.planOptionsFor('smart', true), {});
  assert.deepStrictEqual(Control.planOptionsFor('xom', true), Control.planOptionsFor('xom'));
});

test('price device: hourly outlook with markups from the forecast', () => {
  const Module = require('module'); // eslint-disable-line global-require
  const load = Module._load;
  Module._load = (id, ...rest) => (id === 'homey' ? { Device: class {}, Driver: class {} } : load(id, ...rest));
  const Price = require('../../lib/genericDeviceDrivers/generic_price_device'); // eslint-disable-line global-require
  Module._load = load;
  const settings = { exchangeRate: 1, fixedMarkup: 0.1, forecastEnable: true };
  const dev = Object.assign(Object.create(Price.prototype), {
    settings,
    markupPrices: (l) => PriceCalculator.calculateMarkupPrices(l, settings, 'UTC'),
    fileStore: { set: () => {} },
    error: (err) => {
      throw err;
    },
  });
  const last = Date.UTC(2026, 11, 27, 22);
  const quarter = [400, 200, 150, 50];
  const forecast = Array.from({ length: 7 * 96 }, (_, i) => ({ time: new Date(last - 3600000 + (i * 900000)), price: quarter[i % 4] }));
  dev.setPriceOutlook(forecast, last);
  assert.strictEqual(dev.priceOutlook.size, 120);
  assert.ok(!dev.priceOutlook.has(last));
  const at = () => dev.priceOutlook.get(last + 3600000).map((p) => Math.round(p * 1e6) / 1e6);
  assert.deepStrictEqual(at(), [0.3, 0.2]);
  settings.fixedMarkup = 0.3;
  dev.storePrices([], [], []);
  assert.deepStrictEqual(at(), [0.5, 0.2], 'new markup');
  settings.forecastEnable = false;
  dev.storePrices([], [], []);
  assert.strictEqual(dev.priceOutlook.size, 0, 'forecast off');
});

test('price group 0 (fixed tariff): nothing from a price device in group 0', () => {
  const Helpers = require('../../lib/helpers/ChargeDeviceHelpers'); // eslint-disable-line global-require
  const PriceDrivers = require('../../lib/helpers/PriceDrivers'); // eslint-disable-line global-require
  const orig = PriceDrivers.getDevices;
  const price = (group) => ({
    driver: { id: 'price' }, getSettings: () => ({ tariff_update_group: group }), getStoreValue: () => null, hasCapability: () => true, getId: () => `p${group}`,
  });
  PriceDrivers.getDevices = () => [price(0), price(1)];
  const dev = (group) => ({ ...Helpers, homey: {}, getSettings: () => ({ tariff_update_group: group }) });
  try {
    assert.deepStrictEqual([dev(0)._groupPriceDevices().length, dev(0)._groupPriceLogIds('x').length], [0, 0]);
    assert.deepStrictEqual([dev(1)._groupPriceDevices().length, dev(1)._groupPriceLogIds('x').length], [1, 1]);
  } finally {
    PriceDrivers.getDevices = orig;
  }
});

if (failed) {
  console.log(`\n${failed} failed`);
  process.exitCode = 1;
}
