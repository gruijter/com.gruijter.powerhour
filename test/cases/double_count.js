/* eslint-disable no-console */

'use strict';

const assert = require('assert');
const SourceConflict = require('../../lib/helpers/SourceConflict');
const NegativeHome = require('../../lib/helpers/NegativeHome');
const EnergyDoubleCount = require('../../lib/helpers/EnergyDoubleCount');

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

const applianceMode = (s) => (s.source_device_type === 'Homey device' && ['forecast', 'plan'].includes(s.appliance_mode) ? s.appliance_mode : 'off');

const home = () => {
  const drivers = {};
  const notes = [];
  const settings = {};
  const homey = {
    __: (key, t) => `${key}|${t.devices || t.device || t.name}`,
    setTimeout: () => {},
    notifications: { createNotification: async ({ excerpt }) => notes.push(excerpt) },
    drivers: {
      getDriver: (id) => {
        if (!drivers[id]) throw Error('no driver');
        return drivers[id];
      },
    },
    settings: {
      get: (k) => settings[k],
      set: (k, v) => {
        settings[k] = v;
      },
    },
    clock: { getTimezone: () => 'Europe/Amsterdam' },
  };
  const add = (driverId, name, s) => {
    if (!drivers[driverId]) {
      const list = [];
      drivers[driverId] = { id: driverId, getDevices: () => list, list };
      if (driverId === 'power') drivers[driverId].constructor = { applianceMode };
    }
    const dev = {
      homey, driver: drivers[driverId], getName: () => name, getSettings: () => s, error: () => {},
    };
    drivers[driverId].list.push(dev);
    return dev;
  };
  return {
    homey, add, notes, settings,
  };
};

const PLUG = { source_device_type: 'Homey device', homey_device_id: 'plug', appliance_mode: 'plan' };

(async () => {
  await test('appliance on the EV charger source: warned on both, blocked at pair', async () => {
    const h = home();
    const ev = h.add('evCharger', 'Charger', { homey_device_id: 'plug' });
    const app = h.add('power', 'Washer', PLUG);
    assert.strictEqual(SourceConflict.warning(app), 'warning_double_source|Charger, Washer');
    assert.strictEqual(SourceConflict.warning(ev), 'warning_double_source|Charger, Washer');
    assert.strictEqual(SourceConflict.countedBy(h.homey, PLUG, app), 'Charger');
    assert.strictEqual(h.notes.length, 1);
  });

  await test('one notice per shared source, same text from every device', async () => {
    const h = home();
    const bat = h.add('battery', 'Bat', { homey_device_id: 'plug' });
    const pv = h.add('solar', 'PV', { homey_device_id: 'plug' });
    const app = h.add('power', 'Washer', PLUG);
    for (let i = 0; i < 3; i += 1) [app, bat, pv].forEach((d) => SourceConflict.warning(d));
    assert.strictEqual(h.notes.length, 1);
    assert.strictEqual(h.notes[0], 'warning_double_source|Bat, PV, Washer');
  });

  await test('power summarizer (no appliance) on the same source: no warning', async () => {
    const h = home();
    const ev = h.add('evCharger', 'Charger', { homey_device_id: 'plug' });
    const p = h.add('power', 'Plug', { ...PLUG, appliance_mode: 'off' });
    assert.strictEqual(SourceConflict.warning(ev), null);
    assert.strictEqual(SourceConflict.warning(p), null);
    assert.strictEqual(SourceConflict.countedBy(h.homey, p.getSettings(), p), null);
  });

  await test('hybrid inverter: battery and solar on one device is fine', async () => {
    const h = home();
    const b = h.add('battery', 'Bat', { homey_device_id: 'inv' });
    const s = h.add('solar', 'PV', { source_device_type: 'Homey device', homey_device_id: 'inv' });
    assert.strictEqual(SourceConflict.warning(b), null);
    assert.strictEqual(SourceConflict.warning(s), null);
  });

  await test('two solar devices or two appliances on one source: same source', async () => {
    const h = home();
    const s1 = h.add('solar', 'PV 1', { source_device_type: 'Homey device', homey_device_id: 'inv' });
    h.add('solar', 'PV 2', { source_device_type: 'Homey device', homey_device_id: 'inv' });
    assert.strictEqual(SourceConflict.warning(s1), 'warning_same_source|PV 1, PV 2');
    const a1 = h.add('power', 'A1', PLUG);
    h.add('power', 'A2', PLUG);
    assert.strictEqual(SourceConflict.warning(a1), 'warning_same_source|A1, A2');
  });

  await test('appliance on the grid meter: warned', async () => {
    const h = home();
    h.add('grid', 'Grid', { source_device_type: 'Homey device', homey_device_id: 'p1' });
    const a = h.add('power', 'Home', { ...PLUG, homey_device_id: 'p1' });
    assert.strictEqual(SourceConflict.warning(a), 'warning_double_source|Grid, Home');
  });

  const Q = 15 * 60 * 1000;
  const day0 = Date.parse('2026-12-01T00:00:00+01:00');
  const runDay = (n, start, quartersNeg, w = -400) => {
    let closed = false;
    for (let t = start; t < start + 24 * 3600000; t += 30000) {
      const q = Math.floor((t - start) / Q);
      closed = n.add(t, q < quartersNeg ? w : 300) || closed;
    }
    return closed;
  };

  await test('negative home: 3 days with 2 h below the limit warns, a good day clears', async () => {
    const n = new NegativeHome(null, 'Europe/Amsterdam');
    runDay(n, day0, 8);
    runDay(n, day0 + 86400000, 8);
    runDay(n, day0 + 2 * 86400000, 8);
    assert.strictEqual(n.warned(), false);
    runDay(n, day0 + 3 * 86400000, 0);
    assert.strictEqual(n.warned(), true);
    runDay(n, day0 + 4 * 86400000, 0);
    assert.strictEqual(n.warned(), false);
  });

  await test('negative home: short negatives or a skipped day do not warn', async () => {
    const n = new NegativeHome(null, 'Europe/Amsterdam');
    for (let d = 0; d < 4; d += 1) runDay(n, day0 + d * 86400000, 7);
    assert.strictEqual(n.warned(), false);
    const m = new NegativeHome(null, 'Europe/Amsterdam');
    runDay(m, day0, 8);
    runDay(m, day0 + 86400000, 8);
    runDay(m, day0 + 3 * 86400000, 8);
    runDay(m, day0 + 4 * 86400000, 0);
    assert.strictEqual(m.warned(), false);
  });

  await test('negative home: state survives a restart', async () => {
    const n = new NegativeHome(null, 'Europe/Amsterdam');
    runDay(n, day0, 8);
    runDay(n, day0 + 86400000, 8);
    const r = new NegativeHome(n.state(), 'Europe/Amsterdam');
    runDay(r, day0 + 2 * 86400000, 8);
    runDay(r, day0 + 3 * 86400000, 0);
    assert.strictEqual(r.warned(), true);
  });

  const DEV_DAY = {
    importedPeriod: 16.295, exportedPeriod: 7.128, generatedPeriod: 0.169, consumedPeriod: 36.463, batteryChargedPeriod: 7.242, batteryDischargedPeriod: 8.721,
  };

  await test('Homey Energy: devices above home use (Dev 3 Dec) doubled, normal not', async () => {
    assert.strictEqual(EnergyDoubleCount.isDoubled(DEV_DAY), true);
    assert.strictEqual(EnergyDoubleCount.isDoubled({ ...DEV_DAY, consumedPeriod: 9.5 }), false);
    assert.strictEqual(EnergyDoubleCount.isDoubled({ consumedPeriod: 1 }), null);
  });

  await test('Homey Energy: no verdict when a generator or battery is missing from the report', async () => {
    const pvMissing = { importedPeriod: 12, exportedPeriod: 6, consumedPeriod: 18 };
    assert.strictEqual(EnergyDoubleCount.isDoubled(pvMissing), false);
    const winter = { importedPeriod: 12, exportedPeriod: 0, consumedPeriod: 18 };
    assert.strictEqual(EnergyDoubleCount.isDoubled(winter), true);
    assert.strictEqual(EnergyDoubleCount.isDoubled(winter, { solar: true }), false);
    assert.strictEqual(EnergyDoubleCount.isDoubled(winter, { battery: true }), false);
    assert.strictEqual(EnergyDoubleCount.isDoubled(DEV_DAY, { solar: true, battery: true }), true);
  });

  await test('Homey Energy: warns after 3 doubled days, only with a consumed source', async () => {
    const h = home();
    let report = { electricity: DEV_DAY };
    h.homey.app = { api: { energy: { getReportDay: async () => report } } };
    const dev = h.add('power', 'Use', { source_device_type: 'Homey Energy', homey_energy: 'totalConsumed' });
    dev.updateWarning = async () => {};
    const day = (n) => Date.parse(`2026-12-0${n}T12:00:00+01:00`);
    await EnergyDoubleCount.run(h.homey, day(2));
    await EnergyDoubleCount.run(h.homey, day(2));
    await EnergyDoubleCount.run(h.homey, day(3));
    assert.strictEqual(EnergyDoubleCount.warning(dev), null);
    await EnergyDoubleCount.run(h.homey, day(4));
    assert.strictEqual(EnergyDoubleCount.warning(dev), 'warning_energy_double_count|Use');
    assert.strictEqual(h.notes.length, 1);
    report = { electricity: { ...DEV_DAY, consumedPeriod: 9 } };
    await EnergyDoubleCount.run(h.homey, day(5));
    assert.strictEqual(EnergyDoubleCount.warning(dev), null);
    const other = h.add('power', 'P1', { source_device_type: 'Homey Energy', homey_energy: 'totalCumulative' });
    assert.strictEqual(EnergyDoubleCount.warning(other), null);
  });

  console.log(failed ? `\n${failed} failed` : '\nall passed');
  process.exitCode = failed ? 1 : 0;
})().catch((err) => {
  console.log(err);
  process.exitCode = 1;
});
