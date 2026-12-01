/* eslint-disable no-console, max-classes-per-file */

'use strict';

// Unit cases for planned setup changes (lib/helpers/PendingSetup.js) and the price split at the change date.
// Run: node test/cases/pending_setup.js

const assert = require('assert');
const Module = require('module');

const load = Module._load;
Module._load = function stub(request, ...rest) {
  if (request === 'homey') return { Device: class {}, Driver: class {}, App: class {} };
  return load.call(this, request, ...rest);
};

const PendingSetup = require('../../lib/helpers/PendingSetup');
const PriceDevice = require('../../drivers/price/device');
const en = require('../../locales/en.json');

let failed = 0;
const test = async (name, fn) => {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`FAIL ${name}\n     ${err.message}`);
  }
};

const TZ = 'Europe/Amsterdam';
const homey = {
  __: (k, tokens = {}) => {
    const t = k.split('.').reduce((o, p) => (o ? o[p] : undefined), en) || k;
    return Object.keys(tokens).reduce((s, key) => s.replace(`__${key}__`, tokens[key]), t);
  },
  i18n: { getLanguage: () => 'en' },
  clock: { getTimezone: () => TZ },
  setTimeout: () => 1,
  clearTimeout: () => null,
  notifications: { createNotification: async () => null },
};

const device = (settings, store = {}) => {
  let s = { ...settings };
  const st = { ...store };
  return {
    homey,
    timeZone: TZ,
    isDestroyed: true,
    driver: { ds: { driverId: 'gas' } },
    log: () => null,
    error: () => null,
    getName: () => 'Test',
    getSettings: () => s,
    setSettings: async (x) => {
      s = { ...s, ...x };
    },
    getStoreValue: (k) => st[k],
    setStoreValue: async (k, v) => {
      st[k] = v;
    },
    unsetStoreValue: async (k) => {
      delete st[k];
    },
  };
};

(async () => {
  await test('start of the date is local midnight', () => {
    assert.strictEqual(PendingSetup.startMs('2027-01-01', TZ), Date.parse('2026-12-31T23:00:00Z'));
    assert.strictEqual(PendingSetup.startMs('2027-07-01', TZ), Date.parse('2027-06-30T22:00:00Z'));
    assert.strictEqual(PendingSetup.startMs('2027-02-30', TZ), NaN);
  });

  await test('date must be after today; default is the next month', () => {
    const dev = device({});
    const now = Date.parse('2026-12-01T10:00:00Z');
    assert.strictEqual(PendingSetup.firstDate(dev, now), '2026-12-02');
    assert.strictEqual(PendingSetup.defaultDate(dev, now), '2027-01-01');
    assert.throws(() => PendingSetup.checkDate(dev, '2026-12-01', now));
    assert.strictEqual(PendingSetup.checkDate(dev, '2026-12-02', now), '2026-12-02');
  });

  await test('save keeps only changes, merges, cancels when equal to now', async () => {
    const dev = device({ tariff: 1, markup_month: 5 });
    await PendingSetup.save(dev, '2027-01-01', { tariff: 1.2, markup_month: 5 });
    assert.deepStrictEqual(PendingSetup.get(dev).settings, { tariff: 1.2 });
    await PendingSetup.save(dev, '2027-01-01', { markup_month: 6 });
    assert.deepStrictEqual(PendingSetup.get(dev).settings, { tariff: 1.2, markup_month: 6 });
    assert.deepStrictEqual(PendingSetup.planned(dev), { tariff: 1.2, markup_month: 6 });
    await PendingSetup.save(dev, '2027-01-01', { tariff: 1, markup_month: 5 });
    assert.strictEqual(PendingSetup.get(dev), null);
  });

  await test('applied once when due, then removed', async () => {
    const dev = device({ tariff: 1 }, { pendingSetup: { from: '2020-01-01', settings: { tariff: 2 } } });
    let applied = 0;
    dev.applyPendingSetup = async (settings) => {
      applied += 1;
      await dev.setSettings(settings);
    };
    assert.strictEqual(PendingSetup.isDue(dev), true);
    assert.strictEqual(await PendingSetup.applyIfDue(dev), true);
    assert.strictEqual(await PendingSetup.applyIfDue(dev), false);
    assert.strictEqual(applied, 1);
    assert.strictEqual(dev.getSettings().tariff, 2);
    assert.strictEqual(PendingSetup.get(dev), null);
  });

  await test('not due before the date', () => {
    const dev = device({}, { pendingSetup: { from: '2099-01-01', settings: { tariff: 2 } } });
    assert.strictEqual(PendingSetup.isDue(dev), false);
  });

  await test('price slots from the date use the planned settings', () => {
    const settings = {
      commodity: 'power',
      tariffType: 'dynamic',
      priceInterval: '60',
      exchangeRate: 1,
      vat: 0,
      tax: 0.1,
      fixedMarkup: 0,
      export_vat: 0,
      export_tax: 0.1,
      export_fixedMarkup: 0,
    };
    const dev = device(settings, { pendingSetup: { from: '2027-01-01', settings: { export_tax: 0 } } });
    dev.settings = settings;
    const market = ['2026-12-31T21:00:00Z', '2026-12-31T22:00:00Z', '2026-12-31T23:00:00Z', '2027-01-01T00:00:00Z']
      .map((time) => ({ time, price: 100 }));
    const prices = PriceDevice.prototype.markupPrices.call(dev, market);
    assert.strictEqual(prices.length, 4);
    const exp = prices.map((p) => Math.round(p.exportPrice * 1000) / 1000);
    assert.deepStrictEqual(exp, [0.2, 0.2, 0.1, 0.1]);
    const imp = prices.map((p) => Math.round(p.muPrice * 1000) / 1000);
    assert.deepStrictEqual(imp, [0.2, 0.2, 0.2, 0.2]);
  });

  await test('market change: no split before the date', () => {
    const settings = {
      commodity: 'power', tariffType: 'dynamic', priceInterval: '60', exchangeRate: 1, tax: 0.1, export_tax: 0.1,
    };
    const dev = device(settings, { pendingSetup: { from: '2027-01-01', settings: { tariffType: 'fixed', export_tax: 0 } } });
    dev.settings = settings;
    const prices = PriceDevice.prototype.markupPrices.call(dev, [{ time: '2027-01-01T00:00:00Z', price: 100 }]);
    assert.strictEqual(Math.round(prices[0].exportPrice * 1000) / 1000, 0.2);
  });

  await test('failed apply returns false: init goes on', async () => {
    const dev = device({}, { pendingSetup: { from: '2020-01-01', settings: { tariff: 2 } } });
    dev.applyPendingSetup = async () => {
      throw Error('boom');
    };
    assert.strictEqual(await PendingSetup.applyIfDue(dev), false);
    assert.strictEqual(PendingSetup.get(dev), null);
  });

  await test('later with an empty date is a date error, not now', async () => {
    const PairSetup = require('../../lib/helpers/PairSetup'); // eslint-disable-line global-require
    const dev = device({});
    const choices = [{ id: 'step_price', plan: true }, { id: 'plan_cancel', plan: true, now: false }];
    await assert.rejects(PairSetup.startSet({ homey }, dev, choices, { id: 'step_price', from: '' }), { message: en.repair.plan_date_error });
    assert.strictEqual((await PairSetup.startSet({ homey }, dev, choices, { id: 'step_price', from: null })).plan, null);
    assert.strictEqual((await PairSetup.startSet({ homey }, dev, choices, { id: 'plan_cancel', from: '' })).saved, 'cancelled');
  });

  await test('context change reprices only from the current slot', async () => {
    const start = Date.parse('2026-12-01T10:00:00Z');
    const slots = [start - 3600000, start, start + 3600000].map((t) => ({ time: new Date(t), price: 100 }));
    const dev = device({});
    let stored = null;
    Object.assign(dev, {
      priceContextKey: 'old',
      rawCombinedPrices: slots,
      rawMarketPrices: slots,
      getUTCPeriods: () => ({ periodStart: new Date(start) }),
      storePrices: async (combined, market) => {
        stored = { combined, market };
      },
    });
    await PriceDevice.prototype.refreshPriceContext.call(dev);
    assert.deepStrictEqual(stored.combined.map((p) => p.time.getTime()), [start, start + 3600000]);
    assert.deepStrictEqual(stored.market.map((p) => p.time.getTime()), [start, start + 3600000]);
  });

  if (failed) {
    console.log(`\n${failed} failed`);
    process.exit(1);
  }
})().catch((err) => {
  console.log(err);
  process.exit(1);
});
