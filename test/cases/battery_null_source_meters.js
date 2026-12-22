/* eslint-disable no-console */

'use strict';

// Issue 343: a source that declares kWh meters but reports null (Sessy). Run: node test/cases/battery_null_source_meters.js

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
const GenericDevice = require('../../lib/genericDeviceDrivers/generic_bat_device');
const BatteryDayLog = require('../../lib/helpers/BatteryDayLog');
const ContractYear = require('../../lib/helpers/ContractYear');

let failed = 0;
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-4, `${actual} is not ${expected}`);
const test = async (name, fn) => {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`FAIL ${name}\n     ${err.message}`);
  }
};

const fakeBattery = (caps, store = {}) => {
  const device = Object.create(GenericDevice.prototype);
  Object.assign(device, {
    migrated: true,
    measureAddsToMeter: false,
    sourceCapGroup: { meterCharging: 'meter_power.import', meterDischarging: 'meter_power.export' },
    store: { ...store },
    caps: { meter_power_hidden: 0, ...caps },
    meters: [],
    log: () => {},
    error: () => {},
    hasCapability(cap) {
      return cap in this.caps;
    },
    getStoreValue(key) {
      return this.store[key];
    },
    async setStoreValue(key, value) {
      this.store[key] = value;
    },
    getCapabilityValue(cap) {
      return this.caps[cap];
    },
    async setCapability(cap, value) {
      this.caps[cap] = value;
    },
    async updateMeter(val) {
      this.meters.push({ val, shift: !!this.shiftNextReading });
    },
  });
  return device;
};

const hour = async (device, w) => {
  device.lastMeasure = { value: w, measureTm: new Date(Date.now() - 3600000) };
  await device.updateMeterFromMeasure(w);
};

(async () => {
  await test('null source meters: power is counted', async () => {
    const device = fakeBattery({ meter_kwh_charging: null, meter_kwh_discharging: null });
    await device.updateValue(null, 'meterCharging');
    await device.updateValue(null, 'meterDischarging');
    await hour(device, 1000);
    await hour(device, -500);
    near(device.caps.meter_kwh_charging, 1);
    near(device.caps.meter_kwh_discharging, 0.5);
    assert.deepStrictEqual(device.store.sourceMetersLive, { meterCharging: false, meterDischarging: false });
    await hour(device, 1000);
    near(device.caps.meter_kwh_charging, 2);
  });

  await test('source meters start later: switch once, totals continue', async () => {
    const device = fakeBattery({ meter_kwh_charging: null, meter_kwh_discharging: null });
    await hour(device, 1000);
    await device.updateValue(2880, 'meterCharging');
    await device.updateValue(2405, 'meterDischarging');
    assert.deepStrictEqual(device.store.sourceMetersLive, { meterCharging: true, meterDischarging: true });
    assert.deepStrictEqual([device.caps.meter_kwh_charging, device.caps.meter_kwh_discharging], [2880, 2405]);
    assert.ok(device.meters.slice(-2).every((m) => m.shift));
    await hour(device, 1000);
    near(device.caps.meter_kwh_charging, 2880);
  });

  await test('working source meters (existing device): no switch, no power counting', async () => {
    const device = fakeBattery({ meter_kwh_charging: 2000, meter_kwh_discharging: 1800 });
    await device.updateValue(2001, 'meterCharging');
    assert.strictEqual(device.meters.pop().shift, false);
    await hour(device, 1000);
    near(device.caps.meter_kwh_charging, 2001);
  });

  await test('only the import meter delivers: discharge stays counted from power', async () => {
    const device = fakeBattery({ meter_kwh_charging: null, meter_kwh_discharging: null });
    await device.updateValue(2880, 'meterCharging');
    await device.updateValue(null, 'meterDischarging');
    await hour(device, -500);
    await hour(device, 1000);
    assert.deepStrictEqual([device.caps.meter_kwh_charging, device.caps.meter_kwh_discharging], [2880, 0.5]);
    assert.strictEqual(device.meters.pop().val, 0.5 - 2880);
  });

  const noPeriod = {
    newHour: false, newDay: false, newMonth: false, newYear: false,
  };

  await test('source meters start later: charged and discharged of the periods continue', async () => {
    const periods = ['hour', 'day', 'month', 'year'];
    const caps = Object.fromEntries(periods.flatMap((p) => ['charged', 'discharged'].map((k) => [`meter_kwh_this_${p}.${k}`, 0])));
    const device = fakeBattery({ meter_kwh_charging: 12, meter_kwh_discharging: 10, ...caps }, {
      sourceMetersLive: { meterCharging: false, meterDischarging: false },
      counterReadings: Object.fromEntries(periods.map((p) => [p, { charged: 9, discharged: 8 }])),
    });
    await device.updateValue(2880, 'meterCharging');
    await device.updateCounterPeriods(noPeriod);
    await device.updateValue(2405, 'meterDischarging');
    await device.updateCounterPeriods(noPeriod);
    periods.forEach((p) => {
      assert.deepStrictEqual([device.caps[`meter_kwh_this_${p}.charged`], device.caps[`meter_kwh_this_${p}.discharged`]], [3, 2], p);
    });
    await device.updateValue(2881, 'meterCharging');
    await device.updateCounterPeriods(noPeriod);
    near(device.caps['meter_kwh_this_day.charged'], 4);
    assert.deepStrictEqual(device.counterJumps('charged').map((j) => j.delta), [2868]);
  });

  await test('own Insights across the switch: no jump in period starts and day log', async () => {
    const dayMs = 24 * 3600000;
    const now = Date.now();
    const device = fakeBattery({ meter_kwh_charging: 2885 }, {
      sourceMetersLive: { meterCharging: true, meterDischarging: false },
      counterJumps: [{ kind: 'charged', delta: 2868, tm: now - 5 * dayMs }],
    });
    device.getSettings = () => ({ homey_device_id: null });
    device.getId = () => 'own';
    const { growthSince } = ContractYear;
    ContractYear.growthSince = async () => 2868 + 7;
    const before = await device.counterAt({}, 'meter_kwh_charging', now - 10 * dayMs);
    ContractYear.growthSince = async () => 3;
    const after = await device.counterAt({}, 'meter_kwh_charging', now - dayMs);
    ContractYear.growthSince = growthSince;
    assert.deepStrictEqual([before, after], [2878, 2882]);
    const points = [10, 8, 5.1, 3, 1].map((d) => now - d * dayMs);
    const values = BatteryDayLog.acrossJumps([5, 7, 900, 2882, 2884], points, device.counterJumps('charged'));
    assert.deepStrictEqual(values, [2873, 2875, null, 2882, 2884]);
  });

  Module._load = origLoad;
  console.log(failed ? `\n${failed} failed` : '\nall passed');
  process.exitCode = failed ? 1 : 0;
})().catch((err) => {
  console.log(err);
  process.exitCode = 1;
});
