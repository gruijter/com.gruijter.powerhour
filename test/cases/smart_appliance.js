/* eslint-disable no-console */

'use strict';

// Smart Appliance driver: capability roles of known appliance apps, the pairing list (appliance +
// plug), planning when the appliance reports ready, and the optional start command.
// Run: node test/cases/smart_appliance.js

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
const ApplianceCaps = require('../../lib/helpers/ApplianceCaps');
const ApplianceWindows = require('../../lib/strategies/ApplianceWindows');
const ApplianceModel = require('../../lib/strategies/ApplianceModel');
const ApplianceDevice = require('../../drivers/appliance/device');
const ApplianceDriver = require('../../drivers/appliance/driver');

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

const cap = (type, value, extra = {}) => ({
  type, value, getable: true, setable: false, ...extra,
});

const homeConnect = {
  id: 'hc',
  name: 'zz_Vaatwasser',
  zone: 'kitchen',
  class: 'other',
  driverId: 'homey:app:com.home-connect:dishwasher',
  capabilities: ['onoff', 'alarm_contact', 'bshc_string.remaining_time', 'bshc_string.progress', 'remote_control_active', 'remote_control_start_allowed'],
  capabilitiesObj: {
    onoff: cap('boolean', false, { setable: true }),
    alarm_contact: cap('boolean', false),
    'bshc_string.remaining_time': cap('string', null, { setable: true }),
    'bshc_string.progress': cap('string', null, { setable: true }),
    remote_control_active: cap('boolean', true),
    remote_control_start_allowed: cap('boolean', false),
  },
};

const electrolux = {
  id: 'aeg',
  name: 'zz_Droger',
  zone: 'attic',
  class: 'washer_and_dryer',
  driverId: 'homey:app:com.electrolux-aeg.ocp:laundry',
  capabilities: ['onoff', 'laundry_execute_command', 'measure_doorState', 'measure_remoteControl', 'measure_timeToEnd', 'measure_applianceState'],
  capabilitiesObj: {
    onoff: cap('boolean', false, { setable: true }),
    laundry_execute_command: cap('enum', null, {
      setable: true, getable: false, values: ['ON', 'OFF', 'START', 'PAUSE', 'RESUME', 'STOPRESET'].map((id) => ({ id })),
    }),
    measure_doorState: cap('string', 'Open'),
    measure_remoteControl: cap('string', 'Disabled'),
    measure_timeToEnd: cap('number', 0, { units: 'mins' }),
    measure_applianceState: cap('string', 'Idle'),
  },
};

const plug = (id, name, zone) => ({
  id,
  name,
  zone,
  class: 'socket',
  driverId: 'homey:app:com.gruijter.plugwise2py:circle',
  capabilities: ['onoff', 'measure_power', 'meter_power'],
  capabilitiesObj: {
    onoff: cap('boolean', true, { setable: true }), measure_power: cap('number', 1, { units: 'W' }), meter_power: cap('number', 1500, { units: 'kWh' }),
  },
});

const at = (iso) => new Date(`${iso}+01:00`).getTime();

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

const device = ({ smart, settings = {}, windows = '06:00-14:00, 14:00-23:00' } = {}) => {
  const fired = [];
  const sent = [];
  const dev = Object.create(ApplianceDevice.prototype);
  const stored = {};
  Object.assign(dev, {
    applianceModel: dishwasher(),
    applianceWindows: ApplianceWindows.parse(windows),
    applianceWindowDone: {},
    appliancePlan: null,
    appliancePlanning: true,
    timeZone: TZ,
    capabilityInstances: {},
    homey: {
      app: {
        trigger_appliance_planned_start: async (d, tokens) => fired.push(tokens),
        api: {
          devices: {
            getDevice: async () => ({
              ...smart,
              makeCapabilityInstance: (id, fn) => {
                dev.listeners = { ...dev.listeners, [id]: fn };
                if (!dev.readyListener) dev.readyListener = fn;
                return { destroy: () => {} };
              },
              setCapabilityValue: async (arg) => sent.push(arg),
            }),
          },
        },
      },
      i18n: { getLanguage: () => 'en' },
      __: (k) => k,
    },
    getSettings: () => ({ appliance_device_id: smart.id, smart_start: false, ...settings }),
    getStoreValue: (key) => stored[key],
    setStoreValue: async (key, value) => {
      stored[key] = value;
    },
    getCapabilityValue: () => null,
    log: () => {},
    error: () => {},
    updateAppliancePlanDisplay: async () => {},
    notifyGrid: () => {},
    updateWarning: async () => {},
    priceAt: () => 0.2,
  });
  return { dev, fired, sent };
};

(async () => {
  await test('roles: Home Connect ready, AEG ready and start command', () => {
    assert.deepStrictEqual(ApplianceCaps.resolveApplianceCaps(homeConnect), { ready: 'remote_control_start_allowed' });
    assert.deepStrictEqual(ApplianceCaps.resolveApplianceCaps(electrolux), {
      ready: 'measure_applianceState', remote: 'measure_remoteControl', start: 'laundry_execute_command',
    });
    assert.strictEqual(ApplianceCaps.startValue(electrolux.capabilitiesObj.laundry_execute_command), 'START');
    assert.strictEqual(ApplianceCaps.isReadyValue('Ready to start'), true);
    assert.strictEqual(ApplianceCaps.isReadyValue('Idle'), false);
    assert.strictEqual(ApplianceCaps.isReadyValue(true), true);
    assert.strictEqual(ApplianceCaps.isSmartAppliance(plug('p', 'Plug', 'x')), false);
  });

  await test('pairing list: appliance with the plug of the same name first', async () => {
    const driver = Object.create(ApplianceDriver.prototype);
    driver.ds = driver.driverSpecifics();
    driver.homey = {
      app: {
        manifest: { version: '9.0.7' },
        api: {
          devices: {
            getDevices: async () => ({
              hc: homeConnect,
              aeg: electrolux,
              p1: plug('p1', 'Vaatwasser', 'utility'),
              p2: plug('p2', 'Wasdroger', 'utility'),
              p3: plug('p3', 'Koelkast', 'kitchen'),
            }),
          },
        },
      },
      __: (k) => k,
    };
    driver.error = () => {};
    const list = await driver.discoverDevices();
    const names = list.map((d) => d.name);
    assert.deepStrictEqual(names, ['zz_Vaatwasser (Vaatwasser)', 'zz_Droger (Wasdroger)', 'zz_Vaatwasser (Koelkast)']);
    const first = list[0];
    assert.strictEqual(first.settings.homey_device_id, 'p1');
    assert.strictEqual(first.settings.appliance_device_id, 'hc');
    assert.ok(first.capabilities.includes('appliance_next_run'));
    assert.ok(!first.capabilities.includes('appliance_today'));
  });

  await test('ready: cheapest start planned in the next window, cancelled when not ready', async () => {
    const { dev } = device({ smart: homeConnect });
    await dev.linkSmartAppliance();
    assert.strictEqual(dev.smartReady, false);
    await dev.readyListener(true);
    const plan = dev.appliancePlan;
    assert.ok(plan && plan.byReady);
    const w = dev.readyWindow(plan.createdMs);
    assert.strictEqual(plan.deadline, w.toMs);
    assert.ok(plan.startMs >= Math.max(plan.createdMs, w.fromMs) - 15 * MIN && plan.startMs <= w.toMs);
    assert.deepStrictEqual(dev.windowPlans(Date.now()), []);
    await dev.readyListener(false);
    assert.strictEqual(dev.appliancePlan, null);
  });

  await test('start command only when ticked and ready', async () => {
    const off = device({ smart: electrolux });
    await off.dev.linkSmartAppliance();
    await off.dev.triggerTimeToStart({}, Date.now());
    assert.deepStrictEqual(off.sent, []);
    const on = device({ smart: electrolux, settings: { smart_start: true } });
    await on.dev.linkSmartAppliance();
    await on.dev.triggerTimeToStart({}, Date.now());
    assert.deepStrictEqual(on.sent, []);
    await on.dev.listeners.measure_applianceState('Ready To Start');
    await on.dev.triggerTimeToStart({}, Date.now() + MIN);
    assert.deepStrictEqual(on.sent, [], 'done, door open, remote disabled: not ready');
    await on.dev.listeners.measure_remoteControl('Enabled');
    await on.dev.triggerTimeToStart({}, Date.now() + 2 * MIN);
    assert.deepStrictEqual(on.sent, [{ capabilityId: 'laundry_execute_command', value: 'START' }]);
    assert.strictEqual(on.fired.length, 3);
  });

  if (failed) process.exitCode = 1;
  console.log(failed ? `${failed} failed` : 'all passed');
})().catch((err) => {
  console.log(err);
  process.exitCode = 1;
});
