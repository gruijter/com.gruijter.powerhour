/* eslint-disable no-console */

'use strict';

// Unit cases for EvDayLog, BatteryDayLog and GridDayLog: the history of a source measured in Watt.
// Run: node test/cases/ev_day_log.js

const assert = require('assert');
const BatteryDayLog = require('../../lib/helpers/BatteryDayLog');
const EvDayLog = require('../../lib/helpers/EvDayLog');
const GridDayLog = require('../../lib/helpers/GridDayLog');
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
    const { dev, store } = rig({}, logOf(POWER, night));
    dev.sourceCapGroup = { p1: null, measure: 'measure_power' };
    assert.ok(EvDayLog.historyPending(dev));
    await EvDayLog.fill(dev);
    if (days.length < 3) return;
    assert.strictEqual(EvDayLog.loggedDay(dev, YEAR, 1).charged, 12);
    assert.strictEqual(EvDayLog.loggedDay(dev, YEAR, 1).discharged, 0);
    assert.strictEqual(store.evDayLogFilled, 4);
  });

  await test('repaired from Watt to a kWh meter: the meter counts, not the old Watt setting', async () => {
    const { dev } = rig({ use_measure_source: true }, { ...logOf(POWER, night), ...logOf('homey:device:plug:meter_power', (t) => (t - JAN1) / (24 * HOUR)) });
    dev.sourceCapGroup = { p1: 'meter_power', measure: 'measure_power' };
    await EvDayLog.fill(dev);
    if (days.length < 3) return;
    assert.strictEqual(EvDayLog.loggedDay(dev, YEAR, 1).charged, 1);
  });

  await test('standby below 0 W is 0 kWh, not unknown', async () => {
    const { dev } = rig({}, logOf(POWER, () => -5));
    dev.sourceCapGroup = { measure: 'measure_power' };
    await EvDayLog.fill(dev);
    if (days.length < 3) return;
    assert.strictEqual(EvDayLog.loggedDay(dev, YEAR, 1).charged, 0);
  });

  await test('charger not found yet: tried again, not marked done', async () => {
    const { dev, store } = rig({}, logOf(POWER, night));
    assert.strictEqual((await EvDayLog.fill(dev)).retry, true);
    assert.strictEqual(store.evDayLogFilled, undefined);
  });

  await test('V2X in Watt: unknown, charging and discharging can not be split', async () => {
    const { dev } = rig({ v2x: true }, logOf(POWER, night));
    dev.sourceCapGroup = { measure: 'measure_power' };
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

  const twoWay = (t) => ({ 6: 1000, 18: -500 }[new Date(t).getUTCHours()] || 0);
  const batteryRig = (group, logs, extra = {}) => {
    const { dev, store } = rig({}, logs);
    return { store, dev: Object.assign(dev, { sourceCapGroup: group, sourceMeterLive: () => false, counterJumps: () => [] }, extra) };
  };
  const checkBattery = async ({ dev }, charged, discharged) => {
    await BatteryDayLog.fill(dev);
    if (days.length < 3) return;
    const day = BatteryDayLog.loggedDay(dev, YEAR, 1);
    assert.deepStrictEqual([day.charged, day.discharged, day.est], [charged, discharged, true]);
  };

  await test('battery in Watt: charging and discharging split', () => checkBattery(batteryRig({ soc: 'x', newMeasurePower: 'measure_power' }, logOf(POWER, twoWay)), 6, 3));

  await test('battery in Watt, sign turned', () => checkBattery(
    batteryRig({ soc: 'x', power: 'measure_power.battery' }, logOf('homey:device:plug:measure_power.battery', (t) => -twoWay(t)), { sourcePowerInvert: true }), 6, 3,
  ));

  await test('battery with a Watt value per direction', () => checkBattery(batteryRig({ soc: 'x', chargePower: 'measure_power.in', dischargePower: 'measure_power.out' }, {
    ...logOf('homey:device:plug:measure_power.in', () => 100), ...logOf('homey:device:plug:measure_power.out', () => 50),
  }), 2.4, 1.2));

  await test('battery power without a reliable sign: unknown', async () => {
    const cases = [
      [{ soc: 'x', newMeasurePower: 'measure_power' }, (t) => Math.abs(twoWay(t))],
      [{ soc: 'x', newMeasurePower: 'measure_power', chargingState: 'battery_charging_state' }, twoWay],
    ];
    for (const [group, value] of cases) {
      const { dev } = batteryRig(group, logOf(POWER, value));
      await BatteryDayLog.fill(dev);
      assert.strictEqual(BatteryDayLog.loggedDay(dev, YEAR, 1), null);
    }
  });

  await test('grid in Watt: import and export split', async () => {
    const { dev, store } = rig({ source_device_type: 'Homey device', use_measure_source: true }, logOf(POWER, twoWay));
    dev.directionalLastWatt = 5;
    await GridDayLog.fill(dev);
    assert.strictEqual(store.gridDayLogFilled, 2);
    if (days.length < 3) return;
    const day = GridDayLog.loggedDay(dev, YEAR, 1);
    assert.deepStrictEqual([day.imported, day.exported], [6, 3]);
  });

  await test('update: only sources measured in Watt are filled again', () => {
    const pending = (log, key, stored, group, settings = {}, live = false) => {
      const { dev, store } = batteryRig(group, {});
      const own = { homey_device_id: 'plug', source_device_type: 'Homey device', ...settings };
      Object.assign(dev, { getSettings: () => own, sourceMeterLive: () => live });
      store[key] = stored;
      return log.historyPending(dev);
    };
    const bat = {
      soc: 'x', newMeasurePower: 'measure_power', meterCharging: 'a', meterDischarging: 'b',
    };
    assert.strictEqual(pending(EvDayLog, 'evDayLogFilled', 2, { p1: 'meter_power', measure: 'measure_power' }), false);
    assert.strictEqual(pending(EvDayLog, 'evDayLogFilled', 2, { measure: 'measure_power' }), true);
    assert.strictEqual(pending(EvDayLog, 'evDayLogFilled', 4, { measure: 'measure_power' }), false);
    assert.strictEqual(pending(EvDayLog, 'evDayLogFilled', undefined, { p1: 'meter_power' }), true);
    assert.strictEqual(pending(BatteryDayLog, 'batteryDayLogFilled', 2, bat, {}, true), false);
    assert.strictEqual(pending(BatteryDayLog, 'batteryDayLogFilled', 2, bat), true);
    assert.strictEqual(pending(BatteryDayLog, 'batteryDayLogFilled', 1, bat, {}, true), true);
    assert.strictEqual(pending(GridDayLog, 'gridDayLogFilled', 1, { p1: 'meter_power' }), false);
    assert.strictEqual(pending(GridDayLog, 'gridDayLogFilled', 1, null, { use_measure_source: true }), true);
  });

  console.log(failed ? `\n${failed} failed` : '\nall ok');
  process.exitCode = failed ? 1 : 0;
})().catch((err) => {
  console.log(err);
  process.exitCode = 1;
});
