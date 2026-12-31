/* eslint-disable no-console */

'use strict';

// Totals taken over from another device on the same source (HistoryTakeover). Run: node test/cases/history_takeover.js

const assert = require('assert');
const Module = require('module');

const origLoad = Module._load;
Module._load = function load(request, ...rest) {
  if (request === 'homey') {
    class Base {}
    return {
      Device: Base, Driver: Base, App: Base, SimpleClass: Base,
    };
  }
  return origLoad.call(this, request, ...rest);
};
const SumDevice = require('../../lib/genericDeviceDrivers/generic_sum_device');
const BatDevice = require('../../lib/genericDeviceDrivers/generic_bat_device');
const PairSetup = require('../../lib/helpers/PairSetup');
const GridDevice = require('../../drivers/grid/device');

let failed = 0;
const test = async (name, fn) => {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`FAIL ${name}\n     ${err.stack}`);
  }
};

const cmap = {
  meter_source: 'meter_power',
  this_month: 'meter_kwh_this_month',
  this_year: 'meter_kwh_this_year',
  last_month: 'meter_kwh_last_month',
  last_year: 'meter_kwh_last_year',
};

const home = () => {
  const drivers = {};
  return {
    drivers,
    homey: {
      __: (key, tokens) => (tokens ? `${key} ${tokens.name}` : key),
      app: { manifest: { capabilities: {}, drivers: [{ id: 'solar', settings: [] }] } },
      drivers: {
        getDriver: (id) => {
          if (!drivers[id]) throw Error('no driver');
          return { id, getDevices: () => drivers[id] };
        },
      },
    },
  };
};

const add = (h, driver, id, kwh, money, {
  proto = SumDevice, settings = {}, map = cmap, group = { p1: 'meter_power' }, ...extra
} = {}) => {
  const [ty, ly, tm, lm] = kwh;
  const [my, mly, mm, mlm] = money;
  const caps = {
    [map.meter_source || 'meter_power_hidden']: 5000,
    meter_kwh_this_year: ty,
    meter_kwh_last_year: ly,
    meter_kwh_this_month: tm,
    meter_kwh_last_month: lm,
    meter_money_this_year: my,
    meter_money_last_year: mly,
    meter_money_this_month: mm,
    meter_money_last_month: mlm,
    ...extra.caps,
  };
  const reading = (value, month) => ({
    hour: 0, day: 1, month, year: 2026, meterTm: `${driver}-${month}`, meterValue: value,
  });
  const store = {};
  const d = Object.create(proto.prototype);
  Object.assign(d, {
    homey: h.homey,
    driver: { id: driver },
    ds: { cmap: map },
    store,
    timeZone: 'Europe/Amsterdam',
    startDay: 1,
    startMonth: 0,
    sourceCapGroup: group,
    getId: () => id,
    getName: () => id,
    log: () => {},
    error: (err) => {
      throw err;
    },
    getSettings: () => ({ homey_device_id: 'src', ...settings }),
    getStoreValue: (key) => store[key],
    setStoreValue: async (key, value) => {
      store[key] = value;
    },
    hasCapability: (cap) => cap in caps,
    getCapabilityValue: (cap) => caps[cap],
    getCapabilityOptions: () => ({ units: 'kWh' }),
    setCapability: async (cap, value) => {
      if (cap in caps) caps[cap] = value;
    },
    lastReadingDay: reading(4990, 11),
    lastReadingMonth: reading(5000 - tm, 11),
    lastReadingYear: reading(5000 - ty, 0),
    meterMoney: {
      meterValue: 5000, day: 1, month: mm, year: my, lastYear: mly, lastMonth: mlm,
    },
    fixedMoney: { month: 0, year: 0 },
    ...extra.props,
  });
  d.caps = caps;
  (h.drivers[driver] = h.drivers[driver] || []).push(d);
  return d;
};

const takeKind = (d) => d.fixValues().kinds.find((k) => k.id.startsWith('takeover_'));
const proposed = (kind) => Object.fromEntries(kind.fields.map((f) => [f.id, String(f.take)]));

(async () => {
  await test('solar: only the periods where the old device counted more, kWh and money', async () => {
    const h = home();
    const old = add(h, 'power', 'old', [1264.5, 1294.9, 13.4, 75.8], [272, 257.6, 4.8, 30.5]);
    const d = add(h, 'solar', 'new', [1128.1, null, 13.4, 75.8], [237.1, null, 4.8, 30.5]);
    Object.assign(d, { meterTotalIntegrated: 900, meterSelfConsumed: 600 });
    d.lastReadingYear.selfConsumed = 0;
    d.store.moneySince = 3900;
    const kind = takeKind(d);
    assert.deepStrictEqual(kind.fields.map((f) => f.id), ['total_this_year', 'money_this_year', 'total_last_year', 'money_last_year']);
    assert.strictEqual(kind.fields[0].value, 1128.1);
    await d.applyFixValues({ kind: kind.id, values: proposed(kind) });
    assert.strictEqual(5000 - d.lastReadingYear.meterValue, 1264.5);
    assert.strictEqual(d.lastReadingYear.meterTm, 'power-0');
    assert.strictEqual(Math.round((900 - d.lastReadingYear.totalIntegrated) * 10) / 10, 1128.1);
    assert.strictEqual(d.store.lastReadingYear, d.lastReadingYear);
    assert.strictEqual(d.lastReadingMonth.meterValue, 5000 - 13.4);
    assert.strictEqual(d.caps.meter_kwh_last_year, 1294.9);
    assert.strictEqual(d.meterMoney.year, 272);
    assert.strictEqual(d.meterMoney.lastYear, 257.6);
    assert.strictEqual(d.meterMoney.month, 4.8);
    assert.strictEqual(d.store.moneySince, 5000 - 1264.5);
    assert.strictEqual(takeKind(d), undefined);
    assert.strictEqual(takeKind(old), undefined);
  });

  await test('min/max: only wider values of the same month or year, no minimum on solar', async () => {
    const h = home();
    const state = (year, month) => ({
      reading: {}, day: { min: 0, max: 1 }, month: { month: 11, year: 2026, ...month }, year: { year: 2026, ...year },
    });
    const lastMinMax = state({ min: -2.3, max: 989 }, { min: 0, max: 700, month: 10 });
    add(h, 'power', 'old', [1264, 1294, 13, 75], [272, 257, 4, 30], { props: { lastMinMax } });
    const props = () => ({ lastMinMax: state({ min: 0, max: 900 }, { min: 0, max: 300 }) });
    const solar = add(h, 'solar', 'solar', [1128, null, 13, 75], [237, null, 4, 30], { props: props(), caps: { 'measure_watt_max.year': 900, 'measure_watt_max.month': 300 } });
    const grid = add(h, 'power', 'power', [1128, null, 13, 75], [237, null, 4, 30], { props: props(), caps: { 'measure_watt_max.year': 900, 'measure_watt_min.year': 0 } });
    const ids = (d) => takeKind(d).fields.map((f) => f.id).filter((id) => /^m(ax|in)_/.test(id));
    assert.deepStrictEqual(ids(solar), ['max_year']);
    assert.deepStrictEqual(ids(grid), ['max_year', 'min_year']);
    const kind = takeKind(grid);
    await grid.applyFixValues({ kind: kind.id, values: proposed(kind) });
    assert.strictEqual(grid.caps['measure_watt_max.year'], 989);
    assert.strictEqual(grid.caps['measure_watt_min.year'], -2.3);
    assert.strictEqual(grid.store.lastMinMax.year.min, -2.3);
    assert.strictEqual(grid.lastMinMax.month.max, 300);
  });

  await test('a better value of the new device is never overwritten, also when it came after the proposal', async () => {
    const h = home();
    const state = (min, max) => ({
      reading: {},
      day: {},
      month: {
        month: 11, year: 2026, min, max,
      },
      year: { year: 2026, min, max },
    });
    add(h, 'power', 'old', [1264, 1294, 13, 75], [272, 257, 4, 30], { props: { lastMinMax: state(0, 989) } });
    const d = add(h, 'power', 'new', [1128, null, 13, 75], [237, null, 4, 30], {
      props: { lastMinMax: state(-5, 900) }, caps: { 'measure_watt_max.year': 900, 'measure_watt_min.year': -5 },
    });
    const kind = takeKind(d);
    const values = proposed(kind);
    assert.strictEqual(values.max_year, '989');
    assert.strictEqual(values.min_year, undefined);
    d.lastMinMax.year.max = 1200;
    d.caps['measure_watt_max.year'] = 1200;
    d.caps.meter_kwh_last_year = 1300;
    await d.applyFixValues({ kind: kind.id, values });
    assert.strictEqual(d.lastMinMax.year.max, 1200);
    assert.strictEqual(d.caps['measure_watt_max.year'], 1200);
    assert.strictEqual(d.caps.meter_kwh_last_year, 1300);
    assert.strictEqual(d.meterMoney.lastYear, null);
    assert.strictEqual(d.caps.meter_kwh_this_year, 1264);
  });

  await test('repair: its own choice on the first screen, straight to that device; not under totals or costs', async () => {
    const h = home();
    add(h, 'power', 'old', [1264, 1294, 13, 75], [272, 257, 4, 30]);
    const d = add(h, 'solar', 'new', [1128, null, 13, 75], [237, null, 4, 30]);
    const handlers = {};
    d.driver = {
      ...d.driver, homey: h.homey, ds: {}, manifest: { settings: [] }, log: () => {}, error: () => {},
    };
    PairSetup.registerRepair(d.driver, {
      setHandler: (id, fn) => {
        handlers[id] = fn;
      },
    }, d, async () => [], []);
    const { choices } = await handlers.start_get();
    assert.strictEqual(choices[1].id, 'takeover_old');
    assert.strictEqual(await handlers.start_set({ id: 'takeover_old' }), 'fix_values');
    let data = await handlers.fix_get();
    assert.strictEqual(data.direct, true);
    assert.deepStrictEqual(data.kinds.map((k) => k.id), ['takeover_old']);
    assert.ok(/^[\w-]+$/.test(data.kinds[0].id)); // used in a CSS selector
    await handlers.start_get();
    await handlers.start_set({ id: 'fix' });
    data = await handlers.fix_get();
    assert.deepStrictEqual([data.direct, data.kinds.map((k) => k.id)], [false, ['totals', 'money']]);
    await handlers.start_get();
    await handlers.start_set({ id: 'takeover_old' });
    const kind = (await handlers.fix_get()).kinds[0];
    await handlers.fix_set({ kind: kind.id, values: proposed(kind) });
    const after = await handlers.start_get();
    assert.ok(after.saved);
    assert.ok(!after.choices.some((c) => c.id.startsWith('takeover_')));
  });

  await test('EV charger: kWh and money, not with V2X', async () => {
    const h = home();
    add(h, 'power', 'old', [2275, 2409, 170, 160], [497, 467, 50, 54]);
    const { meter_source: _, ...map } = cmap;
    const ev = add(h, 'evCharger', 'ev', [522, null, 170, 160], [151, null, 50, 54], { proto: BatDevice, map });
    const v2x = add(h, 'evCharger', 'v2x', [522, null, 170, 160], [151, null, 50, 54], { proto: BatDevice, map, settings: { v2x: true } });
    const kind = takeKind(ev);
    await ev.applyFixValues({ kind: kind.id, values: proposed(kind) });
    assert.strictEqual(ev.lastReadingYear.meterValue, 5000 - 2275);
    assert.strictEqual(ev.caps.meter_kwh_last_year, 2409);
    assert.strictEqual(ev.meterMoney.year, 497);
    assert.strictEqual(ev.meterMoney.lastYear, 467);
    assert.strictEqual(takeKind(v2x), undefined);
  });

  await test('not from another energy type, source or meter capability', async () => {
    const h = home();
    add(h, 'gas', 'gas', [2000, 2000, 200, 200], [1, 1, 1, 1]);
    add(h, 'power', 'elsewhere', [2000, 2000, 200, 200], [1, 1, 1, 1], { settings: { homey_device_id: 'x' } });
    add(h, 'power', 'socket2', [2000, 2000, 200, 200], [1, 1, 1, 1], { group: { p1: 'meter_power.2' } });
    add(h, 'power', 'importOnly', [2000, 2000, 200, 200], [1, 1, 1, 1], { group: { p1: 'meter_power', n1: 'x' }, caps: { meter_power: 6000 } });
    const d = add(h, 'power', 'new', [100, null, 10, 10], [1, null, 1, 1]);
    assert.strictEqual(takeKind(d), undefined);
    await assert.rejects(d.applyFixValues({ kind: 'takeover_gas', values: { total_this_year: '1' } }));
  });

  await test('grid: import/export from Insights, money split adds up to the net, home from the balance', async () => {
    const h = home();
    add(h, 'power', 'old', [4800, 5200, 460, 430], [960, 1080, 143, 151]);
    const calls = [];
    const grid = add(h, 'grid', 'grid', [1950, null, 460, 430], [490, null, 143, 151], {
      proto: GridDevice,
      group: { p1: 'meter_power.imported', n1: 'meter_power.exported' },
      caps: {
        'meter_kwh_last_year.exported': null,
        'meter_money_this_year.imported': 500,
        'meter_money_this_year.exported': 100,
        'meter_money_last_year.imported': null,
        'meter_money_last_year.exported': null,
      },
      props: {
        directionalMeter: { importValue: 9000, exportValue: 4000 },
        lastDirectionalReadingYear: { importValue: 7500, exportValue: 3800, homeValue: 5 },
        splitMoney: { month: { imported: 1, exported: 1 }, year: { imported: 500, exported: 100 }, lastYear: { imported: 0, exported: 0 } },
        markStoreDirty: () => {},
        async restoreHistoryExtra(api, starts, cache, periods) {
          calls.push(periods);
          this.lastDirectionalReadingYear = { importValue: 3000, exportValue: 2800, homeFromBalance: true };
          this.caps['meter_kwh_last_year.exported'] = 1000;
        },
      },
    });
    h.homey.app.api = {};
    const kind = takeKind(grid);
    let done;
    const orig = grid.onTotalsTakenOver;
    grid.onTotalsTakenOver = (...args) => {
      done = orig.apply(grid, args); return done;
    };
    await grid.applyFixValues({ kind: kind.id, values: proposed(kind) });
    await done;
    assert.deepStrictEqual(calls, [['year']]);
    assert.strictEqual(grid.lastReadingYear.meterValue, 200);
    assert.strictEqual(grid.lastDirectionalReadingYear.homeFromBalance, true);
    // 1000 kWh more export at its own average of 0.50.
    assert.deepStrictEqual(grid.splitMoney.year, { imported: 1560, exported: 600 });
    const { imported, exported } = grid.splitMoney.lastYear;
    assert.ok(Math.abs(imported - exported - 1080) < 1e-9 && Math.abs(exported - 500) < 1e-9);
    assert.strictEqual(grid.splitMoney.month.imported, 1);
  });

  const p1 = { p1: 'meter_power.imported', n1: 'meter_power.exported' };
  const gridPair = async (kwh, money, { oldSplit, oldCaps = {}, currentExport } = {}) => {
    const h = home();
    add(h, 'grid', 'old', [kwh, null, 10, 10], [money, null, 1, 1], { group: p1, caps: oldCaps, props: { splitMoney: oldSplit } });
    const grid = add(h, 'grid', 'grid', [50, null, 10, 10], [20, null, 1, 1], {
      proto: GridDevice,
      group: p1,
      caps: { 'meter_money_this_year.imported': 20, 'meter_money_this_year.exported': 0 },
      props: {
        directionalMeter: { importValue: 9000, exportValue: 4000 },
        lastDirectionalReadingYear: { importValue: 8950, exportValue: 4000 },
        splitMoney: { month: { imported: 1, exported: 0 }, year: { imported: 20, exported: 0 } },
        tariffHistory: { currentExport },
        markStoreDirty: () => {},
        async restoreHistoryExtra() {
          this.lastDirectionalReadingYear = { importValue: 6900, exportValue: 2000 };
        },
      },
    });
    h.homey.app.api = {};
    const kind = takeKind(grid);
    let done;
    const orig = grid.onTotalsTakenOver;
    grid.onTotalsTakenOver = (...args) => {
      done = orig.apply(grid, args);
      return done;
    };
    await grid.applyFixValues({ kind: kind.id, values: proposed(kind) });
    await done;
    return { ...grid.splitMoney.year, base: grid.lastDirectionalReadingYear.exportValue };
  };
  await test('grid: import and export nearly equal, export money from the export price, not from the net', async () => {
    assert.deepStrictEqual(await gridPair(100, 350, { currentExport: 0.1 }), { imported: 550, exported: 200, base: 2000 });
  });
  await test('grid: the split of the other device is used when it has one', async () => {
    const oldSplit = { year: { imported: 600, exported: 250 } };
    const oldCaps = { 'meter_kwh_this_year.imported': 1100, 'meter_kwh_this_year.exported': 1000 };
    assert.deepStrictEqual(await gridPair(100, 350, { oldSplit, oldCaps, currentExport: 0.1 }), { imported: 600, exported: 250, base: 3000 });
  });

  await test('grid: a split of the other device that covers only part of the period is not used', async () => {
    const oldSplit = { year: { imported: 90, exported: 40 } };
    const oldCaps = { 'meter_kwh_this_year.imported': 300, 'meter_kwh_this_year.exported': 100 };
    assert.deepStrictEqual(await gridPair(1200, 350, { oldSplit, oldCaps, currentExport: 0.1 }), { imported: 550, exported: 200, base: 2000 });
  });

  await test('money: 0 or a lower amount of the other device is not proposed', async () => {
    const h = home();
    add(h, 'power', 'old', [2000, 2000, 13, 75], [0, 50, 4, 30]);
    const d = add(h, 'power', 'new', [1000, 500, 13, 75], [100, 80, 4, 30]);
    const kind = takeKind(d);
    assert.deepStrictEqual(kind.fields.map((f) => f.id), ['total_this_year', 'total_last_year']);
    await d.applyFixValues({ kind: kind.id, values: proposed(kind) });
    assert.strictEqual(d.caps.meter_kwh_this_year, 2000);
    assert.deepStrictEqual([d.meterMoney.year, d.meterMoney.lastYear], [100, 80]);
  });

  await test('a value the user lowers is used, also below the present one', async () => {
    const h = home();
    const state = (max) => ({
      reading: {},
      day: {},
      month: {
        month: 11, year: 2026, min: 0, max: 1,
      },
      year: { year: 2026, min: 0, max },
    });
    add(h, 'power', 'old', [3000, null, 13, 75], [600, null, 4, 30], { props: { lastMinMax: state(989) } });
    const d = add(h, 'power', 'new', [1200, null, 13, 75], [240, null, 4, 30], { props: { lastMinMax: state(900) }, caps: { 'measure_watt_max.year': 900 } });
    const kind = takeKind(d);
    await d.applyFixValues({ kind: kind.id, values: { total_this_year: '1100', money_this_year: '220', max_year: '800' } });
    assert.strictEqual(d.caps.meter_kwh_this_year, 1100);
    assert.strictEqual(d.lastReadingYear.meterValue, 3900);
    assert.strictEqual(d.meterMoney.year, 220);
    assert.strictEqual(d.caps['measure_watt_max.year'], 800);
  });

  await test('periods the other device stopped in are not offered', async () => {
    const h = home();
    const old = add(h, 'power', 'old', [2000, 2000, 300, 200], [400, 400, 60, 40]);
    const d = add(h, 'power', 'new', [1000, null, 10, 100], [200, null, 2, 20]);
    const ids = () => ((takeKind(d) || { fields: [] }).fields.map((f) => f.id).filter((id) => id.startsWith('total_')));
    assert.deepStrictEqual(ids(), ['total_this_year', 'total_last_year', 'total_this_month', 'total_last_month']);
    old.lastReadingMonth.month = 10;
    assert.deepStrictEqual(ids(), ['total_this_year', 'total_last_year']);
    old.lastReadingYear.year = 2025;
    assert.deepStrictEqual(ids(), []);
  });

  await test('source in Watt: only the same Watt capability or its own meter', async () => {
    const offered = (group, cap, settings = { use_measure_source: true }) => {
      const h = home();
      add(h, 'power', 'old', [2000, null, 13, 75], [400, null, 4, 30], { group, caps: { meter_power: 9000 } });
      const props = { sourceWattCap: cap };
      return !!takeKind(add(h, 'solar', 'new', [1000, null, 13, 75], [200, null, 4, 30], { group: undefined, settings, props }));
    };
    assert.ok(offered({ p1: 'meter_power' }, 'measure_power'));
    assert.ok(offered({ p1: 'meter_power.pv' }, 'measure_power.pv'));
    assert.ok(!offered({ p1: 'meter_power.load' }, 'measure_power'));
    assert.ok(!offered({ p1: 'meter_power', n1: 'meter_power.exported' }, 'measure_power'));
    const h = home();
    const settings = { use_measure_source: true };
    add(h, 'power', 'old', [2000, null, 13, 75], [400, null, 4, 30], { settings, props: { sourceCapGroup: undefined, sourceWattCap: 'measure_power.load' } });
    const d = add(h, 'solar', 'new', [1000, null, 13, 75], [200, null, 4, 30], { settings, props: { sourceCapGroup: undefined, sourceWattCap: 'measure_power' }, caps: { meter_power: 9000 } });
    assert.strictEqual(takeKind(d), undefined);
    d.sourceWattCap = 'measure_power.load';
    assert.ok(takeKind(d));
  });

  process.exitCode = failed ? 1 : 0;
})().catch((err) => {
  console.log(err);
  process.exitCode = 1;
});
