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
    assert.strictEqual(device.caps.meter_kwh_charging, 1);
    assert.strictEqual(device.caps.meter_kwh_discharging, 0.5);
    assert.strictEqual(device.store.sourceMetersLive, false);
    await hour(device, 1000);
    assert.strictEqual(device.caps.meter_kwh_charging, 2);
  });

  await test('source meters start later: switch once, totals continue', async () => {
    const device = fakeBattery({ meter_kwh_charging: null, meter_kwh_discharging: null });
    await hour(device, 1000);
    await device.updateValue(2880, 'meterCharging');
    await device.updateValue(2405, 'meterDischarging');
    assert.strictEqual(device.store.sourceMetersLive, true);
    assert.deepStrictEqual([device.caps.meter_kwh_charging, device.caps.meter_kwh_discharging], [2880, 2405]);
    assert.ok(device.meters.slice(-2).every((m) => m.shift));
    await hour(device, 1000);
    assert.strictEqual(device.caps.meter_kwh_charging, 2880);
  });

  await test('working source meters (existing device): no switch, no power counting', async () => {
    const device = fakeBattery({ meter_kwh_charging: 2000, meter_kwh_discharging: 1800 });
    await device.updateValue(2001, 'meterCharging');
    assert.strictEqual(device.meters.pop().shift, false);
    await hour(device, 1000);
    assert.strictEqual(device.caps.meter_kwh_charging, 2001);
  });

  Module._load = origLoad;
  console.log(failed ? `\n${failed} failed` : '\nall passed');
  process.exitCode = failed ? 1 : 0;
})().catch((err) => {
  console.log(err);
  process.exitCode = 1;
});
