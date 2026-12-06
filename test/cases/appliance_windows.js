/* eslint-disable no-console */

'use strict';

// "Ready by" times of program appliances: parsing, occurrences, migration from start windows, and the
// device's "Time to start" per time. Run: node test/cases/appliance_windows.js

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
const ApplianceWindows = require('../../lib/strategies/ApplianceWindows');
const ApplianceModel = require('../../lib/strategies/ApplianceModel');
const TimeHelpers = require('../../lib/helpers/TimeHelpers');
const PowerDevice = require('../../drivers/power/device');

const TZ = 'Europe/Amsterdam';
const MIN = 60 * 1000;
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
const at = (iso) => new Date(`${iso}+01:00`).getTime();
const localHhmm = (ms) => {
  const d = TimeHelpers.toLocalDate(new Date(ms), TZ);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

const dishwasher = () => {
  const start = at('2026-11-01T00:00:00');
  const entries = [];
  for (let t = start; t < start + 14 * 24 * 60 * MIN; t += 5 * MIN) {
    const m = Math.floor((t - start) / MIN) % (24 * 60);
    let v = 2;
    if (m >= 20 * 60 && m < 20 * 60 + 30) v = 2000;
    else if (m >= 20 * 60 + 30 && m < 21 * 60 + 30) v = 100;
    entries.push({ t, v: v + ((t / (5 * MIN)) % 3) });
  }
  return ApplianceModel.learnHistory(ApplianceModel.initModel(), entries, { timezone: TZ });
};

const cheapAt = (ms) => {
  const h = TimeHelpers.toLocalDate(new Date(ms), TZ).getHours();
  return (h >= 10 && h < 12) || (h >= 20 && h < 22) ? 0.10 : 0.30;
};

const device = ({ readyBy = '14:00, 23:30', planHours = 8, planning = true } = {}) => {
  const fired = [];
  const dev = Object.create(PowerDevice.prototype);
  Object.assign(dev, {
    applianceModel: dishwasher(),
    applianceReadyTimes: ApplianceWindows.parseTimes(readyBy),
    settings: { appliance_ready_by: readyBy, appliance_plan_hours: planHours },
    getSettings: () => dev.settings,
    setSettings: async (set) => Object.assign(dev.settings, set),
    applianceWindowDone: {},
    appliancePlan: null,
    appliancePlanning: planning,
    timeZone: TZ,
    homey: {
      app: { trigger_appliance_planned_start: async (d, tokens) => fired.push({ t: dev.now, tokens }) },
      i18n: { getLanguage: () => 'en' },
      __: (k) => k,
    },
    getCapabilityValue: () => null,
    store: {},
    getStoreValue: (key) => dev.store[key],
    setStoreValue: async (key, value) => {
      dev.store[key] = value;
    },
    notifyGrid: () => {},
    log: () => {},
    error: () => {},
    updateAppliancePlanDisplay: async () => {},
    setAppliancePlan: async (plan) => {
      dev.appliancePlan = plan;
    },
    priceAt: cheapAt,
  });
  return { dev, fired };
};

const runDay = async (dev, day) => {
  for (let t = at(`${day}T05:00:00`); t < at(`${day}T23:59:00`); t += MIN) {
    dev.now = t;
    await dev.checkWindows(t);
  }
};

(async () => {
  await test('parse and format', () => {
    assert.deepStrictEqual(ApplianceWindows.parseTimes(''), []);
    assert.strictEqual(ApplianceWindows.formatTimes(ApplianceWindows.parseTimes('23:30 7')), '07:00, 23:30');
    assert.strictEqual(ApplianceWindows.parseTimes('25:00'), null);
  });

  await test('occurrences: start between plan hours before and the program length before the time', () => {
    const runMs = 90 * MIN;
    const occ = ApplianceWindows.readyOccurrences([7], 12, runMs, at('2026-11-20T12:00:00'), at('2026-11-21T12:00:00'), TZ);
    assert.strictEqual(occ.length, 1);
    assert.strictEqual(occ[0].fromMs, at('2026-11-20T19:00:00'));
    assert.strictEqual(occ[0].toMs, at('2026-11-21T05:30:00'));
    const two = ApplianceWindows.readyOccurrences([7, 12], 12, runMs, at('2026-11-21T00:00:00'), at('2026-11-21T12:00:00'), TZ);
    assert.strictEqual(two[1].fromMs, two[0].toMs, 'no overlap');
    const dst = ApplianceWindows.readyOccurrences([4], 3, 0, Date.parse('2026-03-29T00:00:00Z') - 60 * MIN, Date.parse('2026-03-29T12:00:00Z'), TZ);
    assert.strictEqual(dst.length, 1);
    assert.strictEqual(dst[0].toMs - dst[0].fromMs, 3 * 60 * MIN);
    const short = ApplianceWindows.readyOccurrences([7], 2, 3 * 60 * MIN, at('2026-11-20T12:00:00'), at('2026-11-21T12:00:00'), TZ);
    assert.deepStrictEqual(short.map((w) => [w.fromMs, w.toMs]), [[at('2026-11-21T03:45:00'), at('2026-11-21T04:00:00')]], 'plan hours shorter than the program');
  });

  await test('start windows become ready-by times once', async () => {
    const { dev } = device();
    dev.settings = { appliance_windows: '06:00-12:30, 15:30-22:00' };
    await dev.migrateApplianceWindows();
    assert.strictEqual(dev.settings.appliance_ready_by, '14:00, 23:30');
    assert.strictEqual(dev.settings.appliance_plan_hours, 8);
    assert.strictEqual(dev.settings.appliance_windows, '');
    dev.settings.appliance_windows = '01:00-02:00';
    await dev.migrateApplianceWindows();
    assert.strictEqual(dev.settings.appliance_ready_by, '14:00, 23:30', 'not twice');
    dev.settings = { appliance_windows: '00:00-24:00' };
    await dev.migrateApplianceWindows();
    assert.strictEqual(dev.settings.appliance_ready_by, '', 'whole day was the empty default');
    assert.strictEqual(dev.settings.appliance_plan_hours, 12);
  });

  await test('one "Time to start" per time, at the cheapest start', async () => {
    const { dev, fired } = device();
    await runDay(dev, '2026-11-20');
    assert.deepStrictEqual(fired.map((f) => localHhmm(f.t)), ['10:00', '20:00']);
    assert.ok(fired.every((f) => f.tokens.cost > 0));
  });

  await test('a program already run before the time: no start', async () => {
    const { dev, fired } = device();
    dev.applianceModel.runs = [...dev.applianceModel.runs, { start: at('2026-11-20T08:00:00'), end: at('2026-11-20T09:30:00'), kwh: [] }];
    await runDay(dev, '2026-11-20');
    assert.deepStrictEqual(fired.map((f) => localHhmm(f.t)), ['20:00']);
  });

  await test('ready-by and flow plan at the same time: one "Time to start"', async () => {
    const { dev, fired } = device();
    dev.appliancePlan = {
      startMs: at('2026-11-20T10:00:00'), deadline: at('2026-11-20T10:00:00'), notified: false, createdMs: at('2026-11-20T04:00:00'),
    };
    const realNow = Date.now;
    try {
      for (let t = at('2026-11-20T09:55:00'); t < at('2026-11-20T10:20:00'); t += MIN) {
        dev.now = t;
        Date.now = () => t;
        await dev.checkPlannedStart(t);
        await dev.checkWindows(t);
      }
    } finally {
      Date.now = realNow;
    }
    assert.deepStrictEqual(fired.map((f) => localHhmm(f.t)), ['10:00']);
  });

  await test('a flow plan does not change the ready-by starts', async () => {
    const { dev, fired } = device();
    dev.appliancePlan = { startMs: at('2026-11-20T21:00:00'), deadline: at('2026-11-20T22:00:00') };
    await runDay(dev, '2026-11-20');
    assert.deepStrictEqual(fired.map((f) => localHhmm(f.t)), ['10:00', '20:00']);
  });

  await test('flow starts it: the ready-by starts are the forecast', () => {
    const { dev } = device();
    const days = dev.forecastDays();
    const tomorrow = TimeHelpers.getLocalMidnightUTC(new Date(Date.now() + 26 * 60 * MIN), TZ).getTime();
    const later = days.starts.filter((s) => s >= tomorrow);
    assert.ok(later.length >= 10);
    assert.ok(later.every((s) => ['10:00', '20:00'].includes(localHhmm(s))), later.map(localHhmm).join(' '));
    assert.ok(days.dates.length >= 7);
  });

  await test('self-started: ready-by starts are advice, forecast stays habit', () => {
    const { dev } = device({ planning: false });
    assert.strictEqual(dev.forecastDays(), null);
    assert.strictEqual(dev.nextRun().source, 'window');
  });

  await test('flow starts it, no times: only the flow plan is forecast', () => {
    const { dev } = device({ readyBy: '' });
    const now = Date.now();
    const profile = dev.getApplianceProfile();
    const series = () => ApplianceModel.getForecastSeries(dev.applianceModel, profile, now, now + 48 * 60 * MIN, now, TZ, dev.appliancePlan, cheapAt, dev.forecastDays());
    const base = Math.round(dev.applianceModel.baseW || 0);
    assert.ok(series().every((w) => w === base));
    assert.strictEqual(dev.nextRun(), null);
    dev.appliancePlan = { startMs: now + 5 * 60 * MIN, deadline: now + 8 * 60 * MIN };
    assert.ok(series().some((w) => w > base));
    assert.strictEqual(dev.nextRun().source, 'plan');
  });

  await test('self-started, day not used: no habit that day', async () => {
    const { dev } = device({ readyBy: '', planning: false });
    const now = Date.now();
    const profile = dev.getApplianceProfile();
    const today = dev.pickerDate('today');
    const series = () => ApplianceModel.getForecastSeries(dev.applianceModel, profile, now, now + 48 * 60 * MIN, now, TZ, null, cheapAt, dev.forecastDays());
    const onDay = (values, date) => values.filter((w, i) => ApplianceModel.localDay(now + i * 15 * MIN, TZ).date === date);
    const base = Math.round(dev.applianceModel.baseW || 0);
    const tomorrow = dev.pickerDate('tomorrow');
    assert.ok(onDay(series(), tomorrow).some((w) => w > base));
    await dev.setApplianceDay('tomorrow', 'unused');
    assert.ok(onDay(series(), tomorrow).every((w) => w === base));
    assert.deepStrictEqual(dev.applianceOffDates(), [tomorrow]);
    await dev.setApplianceDay('tomorrow', 'auto');
    await dev.setApplianceDay('today', 'unused');
    assert.deepStrictEqual(dev.applianceOffDates(), [today]);
    dev.store.applianceOffDays = ['2020-01-01', today];
    assert.deepStrictEqual(dev.applianceOffDates(), [today]);
  });

  if (failed) process.exitCode = 1;
  console.log(failed ? `${failed} failed` : 'all passed');
})().catch((err) => {
  console.log(err);
  process.exitCode = 1;
});
