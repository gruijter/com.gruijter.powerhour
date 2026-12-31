/* eslint-disable no-console */

'use strict';

// Home load and solar training: a failed Insights or weather read is tried again soon. Run: node test/cases/train_retry.js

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
const TrainRetry = require('../../lib/helpers/TrainRetry');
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

(async () => {
  let weatherDown = false;
  OpenMeteo.fetchHistoric = async () => {
    if (weatherDown) throw new Error('weather down');
    return hours((t) => 800 * sun(t)).map((e) => ({ time: new Date(e.t).getTime(), radiation: e.v }));
  };

  for (const {
    name, Driver, train, value, learned,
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
})().catch((err) => {
  console.log(`FAIL ${err.stack}`);
  process.exitCode = 1;
});
