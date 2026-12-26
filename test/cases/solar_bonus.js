/* eslint-disable no-console */

'use strict';

// lib/helpers/SolarBonus.js: bonus price per slot, meters, planners. Run: node test/cases/solar_bonus.js

const assert = require('assert');
const Module = require('module');

const origLoad = Module._load;
Module._load = function load(request, ...rest) {
  if (request === 'homey') {
    class Base {}
    return { Device: Base, Driver: Base, env: {} };
  }
  return origLoad.call(this, request, ...rest);
};

const PriceDriver = require('../../drivers/price/driver');
const PriceDevice = require('../../drivers/price/device');
const SolarBonus = require('../../lib/helpers/SolarBonus');
const PriceFormula = require('../../lib/PriceFormula');
const PriceShift = require('../../lib/helpers/PriceShift');
const light = require('../../lib/strategies/LightPlanner');
const lp = require('../../lib/strategies/PrecisePlanner');

let failed = 0;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-9, `${msg}: ${a} != ${b}`);

const BUDGET = '9-17;8-18;7-19;7-21;6-21;5-22;6-22;6-21;7-20;8-19;8-17;9-17';
const settings = {
  exchangeRate: 1,
  export_vat: 21,
  export_bonus: true,
  export_bonusPercent: 30,
  export_bonusMax: 0.2,
  export_bonusWindows: BUDGET,
};

test('windows parse', () => {
  assert.strictEqual(SolarBonus.parseWindows(''), null);
  const w = SolarBonus.parseWindows(BUDGET);
  assert.deepStrictEqual(w[0], [9 * 60, 17 * 60]);
  assert.deepStrictEqual(w[5], [5 * 60, 22 * 60]);
  assert.deepStrictEqual(SolarBonus.parseWindows('0-24;-;9:30-17:15;0-0;1-2;1-2;1-2;1-2;1-2;1-2;1-2;1-2').slice(0, 4),
    [[0, 1440], null, [570, 1035], null]);
  ['9-17', '9-17;'.repeat(12), '17-9;8-18;7-19;7-21;6-21;5-22;6-22;6-21;7-20;8-19;8-17;9-17', '9:20-17;8-18;7-19;7-21;6-21;5-22;6-22;6-21;7-20;8-19;8-17;9-17']
    .forEach((v) => assert.throws(() => SolarBonus.parseWindows(v), v));
});

test('bonus per slot: month window, end excluded, price cap, none at 0 or below', () => {
  const at = (iso, price) => PriceFormula.applyPrices([{ time: new Date(iso), price }], settings, 'Europe/Amsterdam')[0];
  const jan10 = at('2027-01-15T09:00:00Z', 100);
  near(jan10.exportPrice, 0.121, 'export');
  near(jan10.solarExportPrice, 0.121 + 0.3 * 0.121, 'jan 10:00 bonus');
  near(at('2027-01-15T07:45:00Z', 100).solarExportPrice, 0.121, 'jan 08:45 outside');
  near(at('2027-01-15T15:45:00Z', 100).solarExportPrice, 0.121 + 0.3 * 0.121, 'jan 16:45 inside');
  near(at('2027-01-15T16:00:00Z', 100).solarExportPrice, 0.121, 'jan 17:00 end excluded');
  near(at('2027-06-15T03:00:00Z', 100).solarExportPrice, 0.121 + 0.3 * 0.121, 'june 05:00 CEST inside');
  near(at('2027-01-15T11:00:00Z', 250).solarExportPrice, 0.3025 + 0.06, 'cap 0.20');
  near(at('2027-01-15T11:00:00Z', 0).solarExportPrice, 0, 'zero');
  near(at('2027-01-15T11:00:00Z', -20).solarExportPrice, -0.0242, 'negative');
  assert.strictEqual(PriceFormula.applyPrices([{ time: new Date('2027-01-15T11:00:00Z'), price: 100 }], { ...settings, export_bonus: false }, 'UTC')[0]
    .solarExportPrice, undefined, 'off');
});

test('bonus also on supplier markup (Zonneplan: 10% of market + 0.02)', () => {
  const zp = {
    exchangeRate: 1, export_fixedMarkup: 0.02, export_bonus: true, export_bonusPercent: 10, export_bonusMarkup: true,
  };
  const at = (price, extra = {}) => PriceFormula.applyPrices([{ time: new Date('2027-06-15T11:00:00Z'), price }], { ...zp, ...extra }, 'UTC')[0];
  near(at(80).solarExportPrice, 0.11, 'market 0.08');
  near(at(-10).solarExportPrice, -0.01 + 0.02 + 0.001, 'market + markup just positive');
  near(at(-30).solarExportPrice, -0.01, 'market + markup negative');
  near(at(80, { export_bonusMarkup: false }).solarExportPrice, 0.108, 'market only');
  near(at(80, { export_vat: 21, export_fixedMarkupInclVat: true, export_fixedMarkup: 0.0242 }).solarExportPrice, 0.0968 + 0.0242 + 0.0121, 'markup incl VAT');
});

test('fixed bonus per kWh (Zonneplan 2027: 10% of market + 0.022, only in window)', () => {
  const zp = {
    exchangeRate: 1, export_bonus: true, export_bonusPercent: 10, export_bonusFixed: 0.022, export_bonusWindows: '0-0;0-0;0-0;0-0;0-0;8-20;0-0;0-0;0-0;0-0;0-0;0-0',
  };
  const at = (iso, price, extra = {}) => PriceFormula.applyPrices([{ time: new Date(iso), price }], { ...zp, ...extra }, 'UTC')[0];
  near(at('2027-06-15T11:00:00Z', 80).solarExportPrice, 0.08 + 0.008 + 0.022, 'in window');
  near(at('2027-06-15T21:00:00Z', 80).solarExportPrice, 0.08, 'outside window');
  near(at('2027-01-15T11:00:00Z', 80).solarExportPrice, 0.08, 'no window that month');
  near(at('2027-06-15T11:00:00Z', -10).solarExportPrice, -0.01, 'none at negative market');
  near(at('2027-06-15T11:00:00Z', 80, { export_bonusPercent: 0 }).solarExportPrice, 0.102, 'fixed only');
});

test('meters count export at the bonus price', () => {
  const args = {
    exportTariff: 0.1, exportPricesNextHours: [0.1, 0.2], solarExportTariff: 0.13, solarExportPricesNextHours: [0.13, 0.2],
  };
  const m = SolarBonus.forMeters(args);
  assert.strictEqual(m.exportTariff, 0.13);
  assert.deepStrictEqual(m.exportPricesNextHours, [0.13, 0.2]);
  assert.strictEqual(SolarBonus.forMeters({ exportTariff: 0.1 }).exportTariff, 0.1);
});

test('solar export price field only with a bonus on a dynamic power tariff', () => {
  const { capabilitiesFor } = Object.getOwnPropertyDescriptors(PriceDriver.prototype);
  const has = (s) => capabilitiesFor.value(s).includes('measure_monetary.export_solar');
  const on = { ...settings, commodity: 'power', tariffType: 'dynamic' };
  assert.strictEqual(has(on), true);
  assert.strictEqual(has({ ...on, export_bonus: false }), false);
  assert.strictEqual(has({ ...on, tariffType: 'fixed' }), false);
  assert.strictEqual(has({ ...on, commodity: 'gas' }), false);
});

test('current solar export price is shown, saving a bonus rebuilds the fields', async () => {
  const { setPriceCapabilities, applySetup } = PriceDevice.prototype;
  const shown = {};
  const state = { pricesThisDay: [], pricesNext8h: [], exportPriceNow: 0.1 };
  const fake = (solarExportPricesNextHours) => ({
    state: { ...state, solarExportPricesNextHours },
    setCapability: async (c, v) => {
      shown[c] = v;
    },
  });
  await setPriceCapabilities.call(fake([0.13, 0.2]));
  assert.strictEqual(shown['measure_monetary.export_solar'], 0.13);
  assert.strictEqual(shown['measure_monetary.export'], 0.1);
  await setPriceCapabilities.call(fake(null));
  assert.strictEqual(shown['measure_monetary.export_solar'], 0.1);
  const save = async (change) => {
    let current = {
      commodity: 'power', tariffType: 'dynamic', export_bonus: false, export_bonusPercent: 10,
    };
    const dev = {
      migrated: true,
      driver: PriceDriver.prototype,
      getSettings: () => current,
      setSettings: async (s) => {
        current = { ...current, ...s };
      },
      validatePriceSettings: () => {},
      restartDevice: async () => {},
      emitGroupLeft: () => {},
      error: () => {},
    };
    await applySetup.call(dev, change);
    return dev.migrated;
  };
  assert.strictEqual(await save({ export_bonus: true }), false);
  assert.strictEqual(await save({ export_fixedMarkup: 0.01 }), true);
});

test('a changed bonus list is a full broadcast', () => {
  const prev = {
    pricesStartTm: 0, priceInterval: 60, pricesNextHours: [1, 2], exportPricesNextHours: [1, 2], solarExportPricesNextHours: [1.3, 2],
  };
  assert.strictEqual(PriceShift.isShiftOnly(prev, { ...prev }), true);
  assert.strictEqual(PriceShift.isShiftOnly(prev, { ...prev, solarExportPricesNextHours: undefined }), false);
});

const N = 96;
const hour = (i) => Math.floor(i / 4);
const net = Array.from({ length: N }, (_, i) => {
  const h = hour(i);
  if (h >= 10 && h < 16) return { surplusW: 2000, deficitW: 0 };
  return { surplusW: 0, deficitW: h >= 17 && h < 22 ? 800 : 300 };
}).map((n) => ({ ...n, usableSurplusW: n.surplusW, usableDeficitW: n.deficitW }));
const prices = Array.from({ length: N }, (_, i) => (hour(i) >= 17 && hour(i) < 22 ? 0.3 : 0.2));
const exportPrices = prices.map((p, i) => (hour(i) >= 10 && hour(i) < 16 ? 0.05 : p - 0.1));
const solarExportPrices = exportPrices.map((p, i) => (hour(i) >= 10 && hour(i) < 16 ? 0.29 : p));
const opts = {
  prices, exportPrices, net, priceInterval: 15, minPriceDelta: 0.02, batCapacity: 5, soc: 0, allowGridCharge: false,
};
const charged = (plan) => Object.values(plan).reduce((a, s) => a + (s.power > 0 ? (s.power * s.duration) / 60000 : 0), 0);
const exported = (plan) => Object.values(plan).filter((s) => s.block === 'discharge').length;

[['light', light.plan], ['LP', lp.plan]].forEach(([name, plan]) => {
  test(`${name}: solar stored without bonus, exported with a bonus above the stored value`, () => {
    const without = plan(opts);
    const withBonus = plan({ ...opts, solarExportPrices });
    assert.ok(charged(without) > 1, `stores without bonus: ${charged(without)}`);
    assert.ok(charged(withBonus) < 0.1, `exports with bonus: ${charged(withBonus)}`);
    assert.strictEqual(exported(withBonus), 0, 'no battery export');
  });
});

(async () => {
  for (const [name, fn] of tests) {
    try {
      // eslint-disable-next-line no-await-in-loop
      await fn();
      console.log(`ok   ${name}`);
    } catch (err) {
      failed += 1;
      console.log(`FAIL ${name}\n     ${err.message}`);
    }
  }
  console.log(failed ? `\n${failed} FAILED` : '\nall passed');
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
