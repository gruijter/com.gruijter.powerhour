/* eslint-disable no-console */

'use strict';

// Unit cases for the flow mode of lib/helpers/SolarControl.js.
// Run: node test/cases/solar_flow_limit.js

const assert = require('assert');
const SolarControl = require('../../lib/helpers/SolarControl');

const t0 = Date.UTC(2026, 11, 8, 12, 0);
const realNow = Date.now;

const makeControl = () => {
  const sent = [];
  const store = {};
  const device = {
    homey: {
      __: (k) => k,
      drivers: { getDriver: () => ({ getDevices: () => [] }) },
      app: { trigger_solar_limit_changed: async (d, tokens) => sent.push({ s: (Date.now() - t0) / 1000, ...tokens }) },
    },
    ds: { cmap: { measure_source: 'measure_power' } },
    tariffHistory: { current: 0.2, currentExport: -0.05 },
    getSettings: () => ({ curtailControl: 'flow', peakPower: 5000 }),
    getCapabilityValue: () => 4000,
    setCapabilityValue: async () => {},
    getStoreValue: (k) => store[k],
    setStoreValue: async (k, v) => {
      store[k] = v;
    },
    log: () => {},
    error: (...args) => {
      throw new Error(args.join(' '));
    },
  };
  return { sent, device, control: new SolarControl(device) };
};

const run = async (control, from, to, gridW) => {
  for (let s = from; s <= to; s += 5) {
    Date.now = () => t0 + (s * 1000);
    await control.tick({ gridW, totalSolarW: 4000 });
  }
};

const cases = {
  'a limit within 30 s of the last trigger is sent afterwards, once': async () => {
    const { sent, control } = makeControl();
    await run(control, 0, 60, -3000);
    await run(control, 65, 180, -3500);
    assert.deepStrictEqual(sent.map((c) => [c.s, c.limit]), [[60, 1200], [90, 700]]);
  },
  'the release is always sent, with the peak power': async () => {
    const { sent, device, control } = makeControl();
    await run(control, 0, 60, -3000);
    device.tariffHistory.currentExport = 0.05;
    await run(control, 65, 300, -3000);
    const last = sent[sent.length - 1];
    assert.strictEqual(last.curtailed, false);
    assert.strictEqual(last.limit, 5000);
    assert.strictEqual(sent.filter((c) => !c.curtailed).length, 1);
  },
};

(async () => {
  let failed = 0;
  for (const [name, fn] of Object.entries(cases)) {
    try {
      await fn();
      console.log(`ok   ${name}`);
    } catch (err) {
      failed += 1;
      console.log(`FAIL ${name}\n     ${err.message}`);
    }
  }
  Date.now = realNow;
  if (failed) {
    console.log(`\n${failed} failed`);
    process.exit(1);
  }
  console.log('\nall ok');
})().catch((err) => {
  console.log(err);
  process.exit(1);
});
