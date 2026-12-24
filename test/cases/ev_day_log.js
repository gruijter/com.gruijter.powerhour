/* eslint-disable no-console */

'use strict';

// Unit cases for lib/helpers/EvDayLog.js: the history of a charger measured in Watt.
// Run: node test/cases/ev_day_log.js

const assert = require('assert');
const EvDayLog = require('../../lib/helpers/EvDayLog');
const SolarHistory = require('../../lib/helpers/SolarHistory');

const HOUR = 3600 * 1000;
const YEAR = new Date().getUTCFullYear();
const JAN1 = Date.UTC(YEAR, 0, 1);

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

const logOf = (id, value) => {
  const values = [];
  for (let t = JAN1; t < Date.now(); t += 6 * HOUR) values.push({ t: new Date(t).toISOString(), v: value(t) });
  return { [id]: { step: 6 * HOUR, values } };
};

const rig = (settings, logs) => {
  const store = {};
  const dev = {
    evDayLog: null,
    fileStore: null,
    timeZone: 'UTC',
    sourceCapGroup: null,
    getId: () => 'ev',
    getData: () => ({ id: 'ev' }),
    getSettings: () => ({ homey_device_id: 'plug', ...settings }),
    getStoreValue: (key) => store[key],
    setStoreValue: async (key, value) => {
      store[key] = value;
    },
    log: () => {},
    error: (err) => {
      throw err;
    },
    homey: {
      clock: { getTimezone: () => 'UTC' },
      app: {
        api: {
          insights: {
            getLog: async ({ id }) => (logs[id] ? { id } : null),
            getLogEntries: async ({ id, resolution }) => (resolution === 'thisYear' ? logs[id] : null),
          },
        },
      },
    },
  };
  return { dev, store };
};

const POWER = 'homey:device:plug:energy_power';
const night = (t) => (new Date(t).getUTCHours() === 0 ? 2000 : 0);

const FileStore = require('../../lib/helpers/FileStore');

FileStore.open = async () => ({ get: () => null, set: () => {}, flush: async () => {} });

(async () => {
  const { days } = SolarHistory.bounds(YEAR, 'UTC');

  await test('charger measured in Watt: days from the power log', async () => {
    const { dev, store } = rig({ use_measure_source: true }, logOf(POWER, night));
    assert.ok(EvDayLog.historyPending(dev));
    await EvDayLog.fill(dev);
    if (days.length < 3) return;
    assert.strictEqual(EvDayLog.loggedDay(dev, YEAR, 1).charged, 12);
    assert.strictEqual(EvDayLog.loggedDay(dev, YEAR, 1).discharged, 0);
    assert.strictEqual(store.evDayLogFilled, 3);
  });

  await test('own Watt capability of the source', async () => {
    const { dev } = rig({ use_measure_source: true }, logOf('homey:device:plug:measure_power.ev', night));
    dev.sourceWattCap = 'measure_power.ev';
    await EvDayLog.fill(dev);
    if (days.length < 3) return;
    assert.strictEqual(EvDayLog.loggedDay(dev, YEAR, 1).charged, 12);
  });

  await test('V2X in Watt: unknown, charging and discharging can not be split', async () => {
    const { dev } = rig({ use_measure_source: true, v2x: true }, logOf(POWER, night));
    await EvDayLog.fill(dev);
    assert.strictEqual(EvDayLog.loggedDay(dev, YEAR, 1), null);
  });

  await test('charger with a kWh meter: still from the meter', async () => {
    const { dev } = rig({}, { ...logOf(POWER, night), ...logOf('homey:device:plug:meter_power', (t) => (t - JAN1) / (24 * HOUR)) });
    dev.sourceCapGroup = { p1: 'meter_power' };
    await EvDayLog.fill(dev);
    if (days.length < 3) return;
    assert.strictEqual(EvDayLog.loggedDay(dev, YEAR, 1).charged, 1);
  });

  console.log(failed ? `\n${failed} failed` : '\nall ok');
  process.exitCode = failed ? 1 : 0;
})().catch((err) => {
  console.log(err);
  process.exitCode = 1;
});
