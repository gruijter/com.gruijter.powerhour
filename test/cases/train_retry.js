/* eslint-disable no-console */

'use strict';

// A failed Insights (or weather) read is tried again soon: home load, solar, totals, counters, appliances, EV, battery. Run: node test/cases/train_retry.js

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

const GridDevice = require('../../drivers/grid/device');
const SolarDevice = require('../../drivers/solar/device');
const OpenMeteo = require('../../lib/providers/OpenMeteo');
const SumDevice = require('../../lib/genericDeviceDrivers/generic_sum_device');
const PowerDevice = require('../../drivers/power/device');
const EvDevice = require('../../drivers/evCharger/device');
const BatteryDevice = require('../../drivers/battery/device');
const ApplianceModel = require('../../lib/strategies/ApplianceModel');
const TrainRetry = require('../../lib/helpers/TrainRetry');
const HistoryRestore = require('../../lib/helpers/HistoryRestore');
const LoadForecastStrategy = require('../../lib/strategies/LoadForecastStrategy');

const HOUR = 3600000;
const now = Math.floor(Date.now() / HOUR) * HOUR;
const sun = (t) => Math.max(0, Math.sin(((new Date(t).getUTCHours() - 6) / 12) * Math.PI));
const hours = (fn) => Array.from({ length: 14 * 24 }, (_, i) => now - (14 * 24 - i) * HOUR).map((t) => ({ t: new Date(t).toISOString(), v: fn(t) }));

const notFound = () => Object.assign(new Error('Not found'), { statusCode: 404 });
const makeDevice = (Driver, { value, broken = () => false, hasLog = true }) => {
  const timers = [];
  const api = {
    insights: {
      getLog: async ({ id }) => {
        if (!hasLog || !id.endsWith(':energy_power')) throw notFound();
        return { id };
      },
      getLogEntries: async () => {
        if (broken()) throw new Error('Timeout');
        return { step: HOUR, values: hours(value) };
      },
    },
  };
  const d = Object.create(Driver.prototype);
  Object.assign(d, {
    timers,
    store: {},
    timeZone: 'UTC',
    plannedLoads: [],
    weeklyProfile: LoadForecastStrategy.initializeProfile(),
    yieldFactors: new Array(96).fill(0),
    forecastData: {},
    peakPowerAllTime: 0,
    fileStore: { set() {} },
    homey: {
      app: { api },
      __: (k) => k,
      drivers: { getDriver: () => ({ getDevices: () => [] }) },
      setTimeout: (fn, ms) => {
        const timer = { fn, ms };
        timers.push(timer);
        return timer;
      },
      clearTimeout: (timer) => timers.splice(timers.indexOf(timer), 1),
    },
    log() {},
    error() {},
    getSettings: () => ({ lat: 52, lon: 5 }),
    getStoreValue: (k) => d.store[k],
    setStoreValue: async (k, v) => {
      d.store[k] = v;
    },
    setCapabilityValue: async () => {},
    getSourceDevice: async () => ({ id: 'src', name: 'src', capabilities: ['measure_power'] }),
    getHomePowerCeilingW: () => 20000,
    updateForecastDisplay: async () => {},
    updateTrainingStatus: async () => {},
  });
  return d;
};
const settle = () => new Promise((resolve) => {
  setTimeout(resolve, 100);
});
const fire = async (d) => {
  const timer = d.timers.shift();
  timer.fn();
  await settle();
  return timer.ms / 60000;
};

const cases = [
  {
    name: 'home load', Driver: GridDevice, train: 'retrainLoadModel', value: () => 500, learned: (d) => d.weeklyProfile.flat().every((v) => v === 500),
  },
  {
    name: 'solar', Driver: SolarDevice, train: 'retrainSolarModel', value: (t) => 2000 * sun(t), learned: (d) => d.yieldFactors.some((v) => v > 0),
  },
];

const year = Date.UTC(new Date().getUTCFullYear() - 3, 0, 1);
const STEP = 6 * HOUR;
const meterLog = { step: STEP, values: Array.from({ length: Math.ceil((now - year) / STEP) }, (_, i) => ({ t: new Date(year + i * STEP).toISOString(), v: i * 6 })) };
const withCaps = (d, caps, settings) => Object.assign(d, {
  caps,
  getName: () => 'dev',
  getId: () => 'own',
  getSettings: () => settings,
  hasCapability: (c) => c in d.caps,
  getCapabilityValue: (c) => d.caps[c],
  setCapability: async (c, v) => {
    d.caps[c] = v;
  },
  unsetStoreValue: async (k) => {
    delete d.store[k];
  },
});

const others = async () => {
  let down = true;
  const meters = (d) => {
    d.homey.app.api.insights = {
      getLog: async ({ id }) => {
        if (down) throw new Error('Timeout');
        return { id };
      },
      getLogEntries: async () => meterLog,
    };
    return d;
  };

  const total = (now - year) / HOUR;
  const makeMeter = () => {
    const d = meters(withCaps(makeDevice(SumDevice, {}), { meter: total }, { source_device_type: 'Homey device', homey_device_id: 'src' }));
    return Object.assign(d, {
      ds: { cmap: { meter_source: 'meter' } }, startDay: 1, startMonth: 0, sourceCapGroup: { p1: 'meter_power' }, lastGroupMeter: { p1: total },
    });
  };
  let d = makeMeter();
  await d.restoreHistory();
  assert.strictEqual(d.lastReadingYear, undefined);
  assert.deepStrictEqual(d.store.historyRestoreOpen, ['day', 'month', 'year'], 'totals: open restore remembered');
  down = false;
  await fire(d);
  const yearStart = (Date.UTC(new Date().getUTCFullYear(), 0, 1) - year) / HOUR;
  assert.ok(Math.abs(d.lastReadingYear.meterValue - yearStart) <= 6, `totals: year start ${d.lastReadingYear.meterValue} vs ${yearStart}`);
  assert.ok(!('historyRestoreOpen' in d.store) && !d.timers.length, 'totals: closed after success');

  down = true;
  d = makeMeter();
  d.totalIds = () => ['year'];
  d.updateAvgMoney = async () => {};
  ['Day', 'Month', 'Year'].forEach((p) => {
    d[`lastReading${p}`] = { meterValue: total - 1 };
  });
  await d.restoreHistory();
  await assert.rejects(d.fixTotals({ year: -5 }));
  assert.ok(d.timers.length === 1 && d.store.historyRestoreOpen, 'totals: a refused Repair keeps the retry');
  await d.fixTotals({ year: 5 });
  assert.ok(!d.timers.length && !d.store.historyRestoreOpen, 'totals: Repair stops the retry');
  down = false;
  const running = d.restoreHistory();
  await d.stopHistoryRestore();
  await running;
  assert.strictEqual(d.lastReadingYear.meterValue, total - 5, 'totals: a running restore does not overwrite Repair');

  d = makeMeter();
  d.lastGroupMeter = {};
  await d.restoreHistory();
  assert.ok(d.timers.length === 1 && d.store.historyRestoreOpen, 'totals: waits for the source meter');
  d.lastGroupMeter = { p1: total };
  d.lastReadingYear = { meterValue: total, selfConsumed: 7, totalIntegrated: 9 };
  await fire(d);
  assert.ok(d.lastReadingYear.meterValue < total && d.lastReadingYear.selfConsumed === 7 && d.lastReadingYear.totalIntegrated === 9, 'totals: self-use base kept');
  assert.ok(!d.timers.length && !d.store.historyRestoreOpen);

  d = makeMeter();
  d.getSettings = () => ({ source_device_type: 'virtual via flow' });
  await d.restoreHistory();
  assert.strictEqual(d.timers.length, 0, 'totals: a source without history is not retried');

  down = true;
  d = makeMeter();
  await d.restoreHistory();
  await d.reanchorBaselines(total + 5000);
  assert.ok(!d.timers.length && !d.store.historyRestoreOpen, 'totals: a replaced meter stops the retry');

  d = makeMeter();
  await d.restoreHistory();
  const waits = [];
  for (let i = 0; i < 5; i += 1) waits.push(await fire(d));
  assert.deepStrictEqual(waits, TrainRetry.DELAYS_MIN);
  const nightly = () => {
    assert.strictEqual(d.timers.length, 1, 'one timer');
    const at = new Date(Date.now() + d.timers[0].ms);
    const slot = at.getUTCMinutes() % 15;
    assert.ok([4, 5].includes(at.getUTCHours()) && slot >= 3 && slot <= 12 && d.timers[0].ms <= 26 * HOUR, `at night, away from the quarter start: ${at.toISOString()}`);
  };
  nightly();
  await fire(d);
  nightly();
  await TrainRetry.rolled(d, 'totals', 'historyRestoreOpen', { newDay: true, newMonth: true });
  assert.deepStrictEqual(d.store.historyRestoreOpen, ['year'], 'totals: a new period no longer needs a restore');
  TrainRetry.cancel(d);
  await TrainRetry.resume(d, 'totals', 'historyRestoreOpen', (n) => d.restoreHistory(n));
  nightly();
  d.lastReadingMonth = { meterValue: 1 };
  let reads = 0;
  const { getLogEntries } = d.homey.app.api.insights;
  d.homey.app.api.insights.getLogEntries = async (args) => {
    reads += 1;
    return getLogEntries(args);
  };
  down = false;
  await fire(d);
  assert.ok(Math.abs(d.lastReadingYear.meterValue - yearStart) <= 6 && d.lastReadingMonth.meterValue === 1, 'totals: only the open period restored');
  assert.ok(reads <= 3, `totals: ${reads} reads`);
  assert.ok(!d.timers.length && !d.store.historyRestoreOpen && !d.store.totalsDailySince, 'totals: closed after the healed read');

  down = true;
  d.store.historyRestoreOpen = ['year'];
  d.store.totalsDailySince = Date.now() - TrainRetry.DAILY_MAX_MS - 1000;
  await TrainRetry.resume(d, 'totals', 'historyRestoreOpen', (n) => d.restoreHistory(n));
  assert.ok(!d.timers.length && !d.store.historyRestoreOpen && !d.store.totalsDailySince, 'totals: stops after 14 days');

  d.store.historyRestoreOpen = ['year'];
  d.store.totalsDailySince = Date.now() - HOUR;
  d.isDestroyed = true;
  await TrainRetry.resume(d, 'totals', 'historyRestoreOpen', (n) => d.restoreHistory(n));
  assert.ok(!d.timers.length && d.store.historyRestoreOpen && d.store.totalsDailySince, 'totals: app stopped during init, the restore stays open');
  d.isDestroyed = false;
  d.store.totalsDailySince = Date.now() - TrainRetry.DAILY_MAX_MS + HOUR;
  const logs = [];
  d.log = (...args) => logs.push(args.join(' '));
  await d.restoreHistory();
  for (let i = 0; i < 6; i += 1) await fire(d);
  assert.ok(d.timers.length === 1 && Date.now() - d.store.totalsDailySince < HOUR, 'totals: a new restore gets its own 14 days');
  assert.ok(!logs.some((l) => l.includes('giving up')), 'totals: the log does not say it gives up');
  assert.strictEqual(logs.filter((l) => l.includes('after 6 attempts')).length, 1, 'totals: end of the short retries logged once');
  assert.strictEqual(logs.filter((l) => l.includes('tonight')).length, 2);

  down = false;
  const rollDuring = async (period, nth) => {
    const m = makeMeter();
    const key = period.toLowerCase();
    const fresh = { meterValue: total };
    const at = m.sourceMeterAt;
    const rollMs = HistoryRestore.periodStarts(new Date(), 1, 0, 'UTC')[key][nth === 1 ? 1 : 0];
    Object.assign(m, {
      ds: { cmap: { meter_source: 'meter', [`last_${key}`]: 'last' } },
      sourceMeterAt: async (...args) => {
        const own = await at.apply(m, args);
        return async (ms) => {
          if (ms === rollMs) {
            m.notePeriodRolls({ [`new${period}`]: true });
            m[`lastReading${period}`] = fresh;
          }
          return own(ms);
        };
      },
    });
    m.caps.last = 42;
    await m.restoreHistoryNow(() => false, [key, 'month']);
    assert.strictEqual(m[`lastReading${period}`], fresh, `totals: ${period} rolled over during the restore keeps its new start (${nth})`);
    assert.ok(m.caps.last === 42 && m.lastReadingMonth, 'totals: other periods restored');
  };
  for (const period of ['Day', 'Year']) {
    await rollDuring(period, 1);
    await rollDuring(period, 2);
  }

  const gridDev = meters(withCaps(makeDevice(GridDevice, {}), { meter: total }, { homey_device_id: 'src' }));
  Object.assign(gridDev, { sourceCapGroup: { p1: 'meter_power' }, lastGroupMeter: { p1: total }, markStoreDirty: () => {} });
  const DAY = 24 * HOUR;
  const spans = { day: [now - 2 * DAY, now - DAY], month: [now - 60 * DAY, now - 30 * DAY] };
  const wasRolled = gridDev.watchPeriodRolls();
  gridDev.notePeriodRolls({ newDay: true });
  gridDev.lastDirectionalReadingDay = { importValue: total };
  const left = await gridDev.restoreHistoryExtra(gridDev.homey.app.api, spans, new Map(), ['day', 'month'], wasRolled);
  assert.ok(gridDev.lastDirectionalReadingDay.importValue === total && gridDev.lastDirectionalReadingMonth.importValue < total, 'grid: import/export start of the new day kept');
  assert.deepStrictEqual(left, []);

  d = makeMeter();
  Object.assign(d, { stops: 0, pollMeter: async () => {} });
  d.stopPolling = () => {
    d.stops += 1;
  };
  d.startPolling(1);
  assert.strictEqual(d.stops, 0, 'polling: starting leaves the other loops running');
  console.log('ok   totals');

  down = true;
  d = meters(withCaps(makeDevice(BatteryDevice, {}), {
    meter_kwh_charging: total, meter_kwh_discharging: total, 'meter_kwh_this_day.charged': 0,
  }, { homey_device_id: 'src' }));
  Object.assign(d, {
    startDay: 1, startMonth: 0, sourceMeterLive: () => false, updateCounterPeriods: async () => {}, counterReadings: {},
  });
  await d.restoreCounterReadings(['month']);
  await d.restoreCounterReadings(['year']);
  assert.deepStrictEqual(d.store.counterRestoreOpen, ['month', 'year'], 'counters: open periods are combined');
  assert.strictEqual(d.timers.length, 1);
  down = false;
  await fire(d);
  assert.ok(Math.abs(d.counterReadings.year.charged - yearStart) <= 6, 'counters: year start');
  assert.ok(d.counterReadings.month && !d.store.counterRestoreOpen && !d.timers.length, 'counters: closed');
  down = true;
  await d.restoreCounterReadings(['month', 'year']);
  for (let i = 0; i < 5; i += 1) await fire(d);
  assert.ok(d.timers.length === 1 && d.timers[0].ms > 0 && d.store.countersDailySince, 'counters: daily after the short retries');
  await TrainRetry.rolled(d, 'counters', 'counterRestoreOpen', { newMonth: true });
  assert.deepStrictEqual(d.store.counterRestoreOpen, ['year']);
  down = false;
  await fire(d);
  assert.ok(!d.timers.length && !d.store.counterRestoreOpen && !d.store.countersDailySince, 'counters: closed after the daily read');
  const month = d.restoreCounterReadings(['month']);
  d.counterReadings = {};
  await Promise.all([month, d.restoreCounterReadings(['month', 'year'], 1)]);
  assert.ok(d.counterReadings.year, 'counters: a restore during another one is not lost');
  const fresh = { charged: total, discharged: total };
  const { counterAt } = d;
  d.counterReadings = { day: { charged: 1, discharged: 1 } };
  let dayRolled = false;
  d.counterAt = async (...args) => {
    if (!dayRolled) {
      dayRolled = true;
      d.notePeriodRolls({ newDay: true });
      d.counterReadings.day = fresh;
    }
    return counterAt.apply(d, args);
  };
  await d.restoreCounterReadings(['day', 'month']);
  assert.deepStrictEqual(d.counterReadings.day, fresh, 'counters: a day that started during the restore keeps its start');
  assert.deepStrictEqual(d.store.counterReadings.day, fresh);
  assert.ok(d.counterReadings.month.charged < total, 'counters: the other period restored');
  d.counterAt = counterAt;

  down = true;
  d.store.countersDailySince = Date.now() - TrainRetry.DAILY_MAX_MS + HOUR;
  d.store.counterRestoreOpen = ['year'];
  await d.restoreCounterReadings(['month']);
  assert.ok(!d.store.countersDailySince && d.store.counterRestoreOpen.length === 2, 'counters: a new failed restore gets its own 14 days');
  TrainRetry.cancel(d);
  console.log('ok   battery counters');

  down = true;
  const wash = (t) => ([10, 11].includes(new Date(t).getUTCHours()) ? 900 : 0);
  const makePower = () => {
    const p = withCaps(makeDevice(PowerDevice, { value: wash, broken: () => down }), { meter: 100 }, { homey_device_id: 'src' });
    return Object.assign(p, {
      ds: { cmap: { meter_source: 'meter' } },
      applianceModel: ApplianceModel.initModel(),
      shown: 0,
      showAppliance: async () => {
        p.shown += 1;
      },
    });
  };
  d = makePower();
  const before = d.applianceModel;
  await d.bootstrapAppliance();
  assert.strictEqual(d.applianceModel, before, 'appliance: model kept');
  assert.notStrictEqual(d.applianceModel.bootstrapped, ApplianceModel.BOOTSTRAP_VERSION, 'appliance: not marked as learned');
  down = false;
  d.applianceModel.run = { start: now };
  await fire(d);
  assert.strictEqual(d.timers.length, 1, 'appliance: waits for the running appliance');
  d.applianceModel.run = null;
  await fire(d);
  assert.strictEqual(d.applianceModel.bootstrapped, ApplianceModel.BOOTSTRAP_VERSION);
  assert.ok(d.applianceModel.runs.length > 5 && d.shown === 1, 'appliance: runs learned and shown');
  down = true;
  d = makePower();
  await d.bootstrapAppliance();
  down = false;
  const readLog = d.homey.app.api.insights.getLogEntries;
  d.homey.app.api.insights.getLogEntries = async (args) => {
    d.applianceModel.run = { start: now };
    return readLog(args);
  };
  await fire(d);
  assert.ok(d.applianceModel.run && d.timers.length === 1, 'appliance: a run that starts during the read is kept');
  console.log('ok   appliance');

  down = true;
  d = withCaps(makeDevice(EvDevice, { value: () => 3700, broken: () => down }), {}, { homey_device_id: 'src', ev_device_id: 'none' });
  Object.assign(d, {
    detected: null,
    bootstrapPriceProfile: async () => {},
    _saveUsageModel: async () => {},
    _updateLearnedProfileSettings: async () => {},
    updatePlan: async () => {},
    _setDetectedPower: async (w) => {
      d.detected = w;
    },
  });
  await d.learnDeparturePattern();
  assert.ok(!d.detected && d.timers.length === 1, 'EV: retry planned');
  down = false;
  await fire(d);
  assert.ok(d.detected === 3700 && !d.timers.length, 'EV: learned');
  console.log('ok   EV charger');

  down = true;
  d = withCaps(makeDevice(BatteryDevice, { value: () => 800, broken: () => down }), {}, { homey_device_id: 'src' });
  Object.assign(d, { sourceDevice: { id: 'src', capabilities: [] }, sourceCapGroup: { power: 'measure_power' } });
  await d.populateHistoryFromInsights();
  assert.strictEqual(d.timers.length, 1, 'battery: retry planned');
  down = false;
  await fire(d);
  assert.ok(d.powerHistory.length > 100 && !d.timers.length, 'battery: history filled');
  down = true;
  Object.assign(d, {
    applyLearnedProps: async () => {}, updateLearnedInfo: async () => {}, capacityKwh: () => 5, maxPowerW: () => 2000,
  });
  d.efficiency = require('../../lib/strategies/BatteryEfficiency').createState();
  await d.bootstrapEfficiency();
  assert.ok(d.timers.length === 1 && !d.store.batteryEfficiencyBootstrapTm, 'battery efficiency: retry planned');
  d.homey.app.api.insights.getLogEntries = async () => {
    throw notFound();
  };
  await fire(d);
  assert.ok(d.store.batteryEfficiencyBootstrapTm && !d.timers.length, 'battery efficiency: a missing log is not a failure');
  console.log('ok   battery');
};

(async () => {
  let weatherDown = false;
  OpenMeteo.fetchHistoric = async () => {
    if (weatherDown) throw new Error('weather down');
    return hours((t) => 800 * sun(t)).map((e) => ({ time: new Date(e.t).getTime(), radiation: e.v }));
  };

  for (const {
    name, key = name, Driver, train, value, learned,
  } of cases) {
    let down = true;
    let d = makeDevice(Driver, { value, broken: () => down });
    await d[train](true);
    assert.ok(!learned(d), `${name}: nothing learned while Insights fails`);
    assert.strictEqual(d.timers.length, 1, `${name}: retry planned`);
    assert.strictEqual(await fire(d), 2);
    assert.strictEqual(d.timers[0].ms, 5 * 60000, `${name}: second retry later`);
    down = false;
    await fire(d);
    assert.ok(learned(d), `${name}: learned after Insights is back`);
    assert.strictEqual(d.timers.length, 0, `${name}: no retry after success`);

    d = makeDevice(Driver, { value, broken: () => true });
    await d[train](false);
    const waits = [];
    while (d.timers.length) waits.push(await fire(d));
    assert.deepStrictEqual(waits, TrainRetry.DELAYS_MIN, `${name}: stops after the last delay`);

    d = makeDevice(Driver, { value, hasLog: false });
    await d[train](true);
    assert.strictEqual(d.timers.length, 0, `${name}: no history is not a failure`);

    d = makeDevice(Driver, { value, broken: () => true });
    await d[train](true);
    await d[train](true);
    assert.strictEqual(d.timers.length, 1, `${name}: a new training replaces the planned retry`);
    TrainRetry.cancel(d);
    assert.strictEqual(d.timers.length, 0, `${name}: cancelled`);

    d = makeDevice(Driver, { value, broken: () => true });
    const blend = d[train](false);
    await d[train](true);
    await blend;
    assert.strictEqual(d.scratchOpen[key], true, `${name}: from scratch asked during a training is done after it`);
    await d[train](false);
    assert.strictEqual(d.scratchOpen[key], true, `${name}: the nightly training keeps from scratch open`);
    let count = 0;
    while (d.timers.length) {
      await fire(d);
      count += 1;
    }
    assert.ok(count === TrainRetry.DELAYS_MIN.length && !d.scratchOpen[key], `${name}: then stops too`);

    d = makeDevice(Driver, { value, broken: () => true });
    d.isDestroyed = true;
    await d[train](true);
    assert.strictEqual(d.timers.length, 0, `${name}: no retry on a removed device`);
    console.log(`ok   ${name}`);
  }

  weatherDown = true;
  const d = makeDevice(SolarDevice, { value: (t) => 2000 * sun(t) });
  d.manualCurtailment = true;
  await d.retrainSolarModel(true);
  assert.strictEqual(d.timers.length, 1, 'solar: weather failure is retried');
  d.manualCurtailment = true;
  weatherDown = false;
  await fire(d);
  assert.ok(cases[1].learned(d), 'solar: learned after the weather is back');
  assert.strictEqual(d.manualCurtailment, true, 'solar: a retry leaves curtailment alone');
  console.log('ok   solar weather');

  await others();
})().catch((err) => {
  console.log(`FAIL ${err.stack}`);
  process.exitCode = 1;
});
