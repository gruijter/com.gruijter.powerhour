/* eslint-disable no-console, max-classes-per-file */

'use strict';

// Monitors with Watt as source: the power read at start and at the hourly check reaches the
// monitor, also when the source does not change afterwards (issue #371). Run: node test/cases/watt_source.js

const assert = require('assert');
const Module = require('module');

const load = Module._load;
Module._load = function stub(request, ...args) {
  if (request === 'homey') return { Device: class {}, Driver: class {}, App: class {} };
  return load.call(this, request, ...args);
};
const SumDevice = require('../../lib/genericDeviceDrivers/generic_sum_device');
const GridDevice = require('../../drivers/grid/device');
const SolarDevice = require('../../drivers/solar/device');
const PowerDevice = require('../../drivers/power/device');

const HOUR = 60 * 60 * 1000;
let failed = 0;
const test = async (name, fn) => {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`FAIL ${name}: ${err.message}`);
  }
};

const make = (Cls, {
  sourceW, shownW = 1725, lastW = shownW, cap = 'measure_power', shownCap = 'measure_watt_solar', type = 'Homey device',
}) => {
  const caps = { [shownCap]: shownW, meter_power_hidden: 100 };
  const minMax = [];
  const dev = Object.create(Cls.prototype);
  Object.assign(dev, {
    migrated: true,
    settings: { source_device_type: type, use_measure_source: true },
    ds: { cmap: { meter_source: 'meter_power_hidden', measure_source: shownCap } },
    sourceWattCap: cap,
    sourceDevice: { capabilitiesObj: { measure_power: { value: 999 }, [cap]: { value: sourceW } } },
    lastMeasure: { value: lastW, measureTm: new Date(Date.now() - HOUR) },
    lastMinMax: { reading: { meterValue: 100 } },
    getCapabilityValue: (id) => caps[id],
    setCapability: async (id, value) => {
      caps[id] = value;
    },
    checkMinMax: async (value) => minMax.push(value),
    updateMeter: async (value) => {
      caps.meter_power_hidden = value;
    },
    log() {},
    error(err) {
      throw err instanceof Error ? err : new Error(err);
    },
  });
  return { dev, caps, minMax };
};

(async () => {
  for (const [name, Cls, shownCap] of [
    ['solar', SolarDevice, 'measure_watt_solar'],
    ['power', PowerDevice, 'measure_watt_avg'],
    ['grid', GridDevice, 'measure_watt_grid'],
  ]) {
    await test(`${name}: a source at 0 W clears the old power at start and at the hourly check`, async () => {
      const { dev, caps, minMax } = make(Cls, { sourceW: 0, shownCap });
      await dev.updateMeterFromMeasure(null);
      assert.strictEqual(caps[shownCap], 0);
      assert.deepStrictEqual(minMax, [0]);
    });
  }

  await test('kWh stops after the check that reads 0 W', async () => {
    const { dev, caps } = make(SumDevice, { sourceW: 0 });
    await dev.updateMeterFromMeasure(null);
    assert.ok(Math.abs(caps.meter_power_hidden - 101.725) < 0.001);
    dev.lastMeasure.measureTm = new Date(Date.now() - HOUR);
    await dev.updateMeterFromMeasure(null);
    assert.ok(Math.abs(caps.meter_power_hidden - 101.725) < 0.001);
  });

  await test('the chosen power field is read, not measure_power', async () => {
    const { dev, caps } = make(SumDevice, { sourceW: 250, cap: 'measure_power.pv' });
    await dev.updateMeterFromMeasure(null);
    assert.strictEqual(caps.measure_watt_solar, 250);
  });

  await test('no value from the source: the monitor keeps its power and meter', async () => {
    const { dev, caps, minMax } = make(SumDevice, { sourceW: null });
    await dev.updateMeterFromMeasure(null);
    assert.deepStrictEqual([caps.measure_watt_solar, caps.meter_power_hidden, minMax.length], [1725, 100, 0]);
  });

  await test('a listener value is not written a second time', async () => {
    const { dev, caps, minMax } = make(SumDevice, { sourceW: 0 });
    await dev.updateMeterFromMeasure(600);
    assert.deepStrictEqual([caps.measure_watt_solar, minMax.length, dev.lastMeasure.value], [1725, 0, 600]);
  });

  await test('grid: the import/export split uses the power just read', async () => {
    const { dev } = make(GridDevice, { sourceW: -800, shownCap: 'measure_watt_grid' });
    dev.directionalLastWatt = 1725;
    await dev.updateMeterFromMeasure(null);
    assert.strictEqual(dev.directionalLastWatt, -800);
  });

  await test('Homey Energy has no source device to read', async () => {
    const { dev, caps } = make(SumDevice, { sourceW: 0, type: 'Homey Energy' });
    await dev.updateMeterFromMeasure(null);
    assert.strictEqual(caps.measure_watt_solar, 1725);
  });

  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.log(err);
  process.exit(1);
});
