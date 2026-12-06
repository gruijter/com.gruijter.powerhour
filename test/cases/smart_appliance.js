/* eslint-disable no-console */

'use strict';

// Smart Appliance driver: capability roles of known appliance apps, pairing (appliance, then the
// meter plug or none), planning when the appliance reports ready, the optional start command and
// the estimate without a meter plug.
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
    driver: Object.create(ApplianceDriver.prototype),
    homey: {
      app: {
        trigger_appliance_planned_start: async (d, tokens) => fired.push(tokens),
        api: {
          devices: {
            getDevice: async () => ({
              ...smart,
              makeCapabilityInstance: (id, fn) => {
                dev.listeners = { ...dev.listeners, [id]: fn };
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
    assert.deepStrictEqual(ApplianceCaps.resolveApplianceCaps(homeConnect), {
      ready: 'remote_control_start_allowed', running: 'bshc_string.progress', timeLeft: 'bshc_string.remaining_time',
    });
    assert.deepStrictEqual(ApplianceCaps.resolveApplianceCaps(electrolux), {
      ready: 'measure_applianceState',
      remote: 'measure_remoteControl',
      running: 'measure_applianceState',
      timeLeft: 'measure_timeToEnd',
      start: 'laundry_execute_command',
    });
    assert.strictEqual(ApplianceCaps.startValue(electrolux.capabilitiesObj.laundry_execute_command), 'START');
    assert.strictEqual(ApplianceCaps.isReadyValue('Ready to start'), true);
    assert.strictEqual(ApplianceCaps.isReadyValue('Idle'), false);
    assert.strictEqual(ApplianceCaps.isReadyValue(true), true);
    assert.strictEqual(ApplianceCaps.isSmartAppliance(plug('p', 'Plug', 'x')), false);
  });

  await test('store apps: wash appliances found by class or driver name, others not', () => {
    const dev = (driverId, cls, caps) => ({
      driverId: `homey:app:${driverId}`,
      class: cls,
      capabilities: caps,
      capabilitiesObj: Object.fromEntries(caps.map((id) => [id, cap(/enabled|enable$|allowed/.test(id) ? 'boolean' : 'string', null)])),
    });
    const cases = [
      ['com.miele:washing_machine', 'washer', ['display_status', 'display_time_remaining'], 'washer', null],
      ['nl.arendz.miele:washing-machine', 'other', ['status', 'remaining_time', 'remote_enable'], 'washer', 'remote_enable'],
      ['com.lge.thinq.appliance:dish_washer', 'dishwasher', ['lg_dish_washer_current_state', 'lg_remote_control_enabled', 'lg_remain_time'], 'dishwasher', 'lg_remote_control_enabled'],
      ['com.lucaamo.hon:washing-machine', 'washer', ['remote_control_enabled', 'washer_job_state', 'measure_remaining_time'], 'washer', 'remote_control_enabled'],
      ['com.smartthings:dryer', 'dryer', ['samsung_dryer_current_job_state', 'samsung_dryer_remote_controller_enabled'], 'dryer', 'samsung_dryer_remote_controller_enabled'],
      ['com.electrolux-aeg.ocp:dishwasher', 'washer_and_dryer', ['measure_applianceState'], 'dishwasher', 'measure_applianceState'],
      ['com.electrolux-aeg.ocp:air-conditioning', 'washer_and_dryer', ['measure_applianceState'], null, null],
      ['com.home-connect:oven', 'other', ['remote_control_start_allowed', 'bshc_string.progress'], null, null],
      ['com.home-connect:washer-dryer', 'other', ['remote_control_start_allowed'], 'washer_and_dryer', 'remote_control_start_allowed'],
      ['com.lge.thinq.appliance:washtower_dryer', 'dryer', [], 'dryer', null],
      ['x:combi_steam_oven', 'other', ['remote_control_start_allowed'], null, null],
      ['x:coffee_combo', 'other', ['remote_control_start_allowed'], null, null],
      ['x:heat_pump_dryer', 'dryer', ['remote_control_start_allowed'], 'dryer', 'remote_control_start_allowed'],
    ];
    cases.forEach(([id, cls, caps, type, ready]) => {
      const d = dev(id, cls, caps);
      assert.strictEqual(ApplianceCaps.applianceType(d), type, id);
      assert.strictEqual(ApplianceCaps.resolveApplianceCaps(d).ready || null, type ? ready : ApplianceCaps.resolveApplianceCaps(d).ready || null, id);
      assert.strictEqual(ApplianceCaps.isSmartAppliance(d), !!(type && ready), id);
    });
    ['Running', 'In use', 'drying', 'preWash', 'aiWash'].forEach((v) => assert.strictEqual(ApplianceCaps.isRunningValue(v), true, v));
    ['finished', 'idle', 'none', 'delayWash', 'Programmed'].forEach((v) => assert.strictEqual(ApplianceCaps.isRunningValue(v), false, v));
  });

  await test('pairing: appliances only; meter plug choice with none first, then the likely plug', async () => {
    const driver = Object.create(ApplianceDriver.prototype);
    driver.ds = driver.driverSpecifics();
    driver.homey = {
      app: {
        manifest: require('../../app.json'),
        api: {
          devices: {
            getDevices: async () => ({
              hc: homeConnect,
              aeg: electrolux,
              p1: plug('p1', 'Vaatwasser', 'utility'),
              p2: plug('p2', 'Wasdroger', 'utility'),
              p3: plug('p3', 'Koelkast', 'kitchen'),
            }),
            getDevice: async ({ id }) => ({ hc: homeConnect, p1: plug('p1', 'Vaatwasser', 'utility') }[id] || null),
          },
        },
      },
      __: (k) => k,
    };
    driver.error = () => {};
    driver.getDevices = () => [{ getSettings: () => ({ appliance_device_id: 'aeg' }) }];
    assert.deepStrictEqual((await driver.discoverDevices()).map((d) => d.name), ['zz_Vaatwasser'], 'already paired not listed');
    driver.getDevices = () => [{ getSettings: () => ({ appliance_device_id: 'aeg' }) }, { getSettings: () => ({ appliance_device_id: 'hc' }) }];
    await assert.rejects(driver.pairList(), /appliance_none_found/, 'all paired: tell to use Power Monitor');
    driver.getDevices = () => [];
    const own = { getSettings: () => ({ appliance_device_id: 'aeg', homey_device_id: 'p2', source_device_type: 'Homey device' }) };
    driver.getDevices = () => [own, { getSettings: () => ({ appliance_device_id: 'hc' }) }];
    const repairList = await driver.discoverDevices(own);
    assert.deepStrictEqual(repairList.map((d) => [d.name, d.settings.homey_device_id]), [['zz_Droger', 'p2']], 'repair: own appliance with its plug');
    assert.ok(driver.sourceSettingIds().includes('appliance_device_id'), 'repair saves the chosen appliance');
    driver.getDevices = () => [];
    const list = await driver.pairList();
    assert.deepStrictEqual(list.map((d) => d.name), ['zz_Vaatwasser', 'zz_Droger']);
    const dev = list[0];
    assert.strictEqual(dev.settings.source_device_type, 'appliance estimate');
    assert.ok(dev.capabilities.includes('appliance_next_run'));
    assert.ok(!dev.capabilities.includes('appliance_today'));
    assert.ok(!driver.setupSettings(dev).includes('smart_start'), 'Home Connect: no start capability, no checkbox');
    assert.ok(driver.setupSettings(list[1]).includes('smart_start'), 'AEG: start command');
    const options = await driver.setupOptions({ id: 'appliance_meter' }, dev);
    assert.deepStrictEqual(options.map((o) => o.id), ['none', 'p1', 'p3', 'p2']);
    const PairSetup = require('../../lib/helpers/PairSetup');
    const saved = await PairSetup.parseSetup(driver, dev, dev.settings, { settings: { appliance_meter: 'p1', appliance_kwh: 1 } }, true, { budget: false });
    assert.strictEqual(saved.homey_device_id, 'p1', 'a plug id survives saving');
    const bogus = { appliance_meter: 'gone' };
    driver.setupParsed(bogus);
    assert.strictEqual(bogus.homey_device_id, undefined);
    assert.strictEqual(driver.viewValue('appliance_meter', { source_device_type: 'Homey device', homey_device_name: 'Wasdroger' }, 'none'), 'Wasdroger');
    const withPlug = { appliance_meter: 'p1' };
    driver.setupParsed(withPlug);
    assert.strictEqual(withPlug.source_device_type, 'Homey device');
    assert.strictEqual(withPlug.homey_device_id, 'p1');
    assert.strictEqual(withPlug.homey_device_name, 'Vaatwasser');
    const none = { appliance_meter: 'none' };
    driver.setupParsed(none);
    assert.strictEqual(none.source_device_type, 'appliance estimate');
    assert.strictEqual(driver.setupValue('appliance_meter', 'none', dev, { settings: { source_device_type: 'Homey device', homey_device_id: 'p2' } }), 'p2');
  });

  await test('no meter plug: estimated power while running, duration from time left', async () => {
    const { dev } = device({ smart: electrolux, settings: { source_device_type: 'appliance estimate', appliance_kwh: 0.5 } });
    dev.driver = { constructor: ApplianceDriver };
    dev.applianceModel = ApplianceModel.initModel();
    await dev.linkSmartAppliance();
    assert.strictEqual(dev.isApplianceReady(), true);
    assert.strictEqual(dev.estimatedPowerW(), 0);
    await dev.listeners.measure_timeToEnd(86);
    await dev.listeners.measure_applianceState('Running');
    await dev.listeners.measure_timeToEnd(86);
    assert.strictEqual(dev.getStoreValue('smartDurationMin'), 86);
    assert.strictEqual(dev.getApplianceProfile().durationMin, 86);
    assert.strictEqual(dev.estimatedPowerW(), Math.round((0.5 * 60000) / 86));
    await dev.listeners.measure_applianceState('Ready To Start');
    assert.strictEqual(dev.estimatedPowerW(), 0);
  });

  await test('no meter plug: program curve from the grid meter minus Homey Energy and PbtH loads', async () => {
    const { dev } = device({ smart: electrolux, settings: { source_device_type: 'appliance estimate', appliance_kwh: 0.5 } });
    dev.driver = { constructor: ApplianceDriver };
    dev.applianceModel = ApplianceModel.initModel();
    dev.getId = () => 'self';
    dev.smartDevice = electrolux;
    const start = at('2026-12-01T10:00:00');
    const history = [];
    const live = (t) => (t >= start + 15 * MIN && t < start + 60 * MIN ? 400 : 50);
    for (let t = start - 60 * MIN; t < start + 90 * MIN; t += 5 * MIN) {
      let w = 300 + live(t);
      if (t >= start && t < start + 15 * MIN) w += 2000;
      else if (t >= start + 15 * MIN && t < start + 60 * MIN) w += 600 + 100;
      history.push({ time: t, power: w });
    }
    const flowFed = { getSettings: () => ({ homey_device_id: 'x' }), getAvgPower: (from) => (from >= start + 10 * MIN && from < start + 55 * MIN ? 100 : 0) };
    const plugged = { getSettings: () => ({ homey_device_id: 'plug1' }), getAvgPower: () => 999 };
    const drivers = { grid: [{ powerHistory: history }], power: [flowFed, plugged], appliance: [dev] };
    dev.homey.drivers = {
      getDriver: (id) => ({ getDevices: () => drivers[id] || [] }),
      getDrivers: () => Object.fromEntries(Object.entries(drivers).map(([id, list]) => [id, { getDevices: () => list.map((d) => ({ getId: () => d.getId && d.getId() })) }])),
    };
    let now = 0;
    dev.homey.app.api.energy = {
      getLiveReport: async ({ zone } = {}) => (zone ? {
        items: [
          { type: 'device', id: 'plug1', values: { W: live(now) } },
          {
            type: 'device', id: 'bat', isHomeBattery: true, values: { W: 3000 },
          },
          { type: 'device', id: 'aeg', values: { W: 500 } },
        ],
      } : { items: [{ type: 'zone', id: 'z1' }, { type: 'cumulative', id: 'p1', values: { W: 5000 } }] }),
    };
    for (now = start - 60 * MIN; now < start + 90 * MIN; now += 5 * MIN) await dev.sampleLoads(now);
    assert.strictEqual(dev.knownLoadAt(start + 20 * MIN), 500);
    const { getLiveReport } = dev.homey.app.api.energy;
    dev.homey.app.api.energy.getLiveReport = async ({ zone } = {}) => (zone ? null : getLiveReport({}));
    await assert.rejects(dev.sampleLoads(start + 200 * MIN), 'failed zone report');
    assert.strictEqual(dev.knownLoadAt(start + 200 * MIN), null, 'no 0 W sample stored');
    dev.homey.app.api.energy.getLiveReport = getLiveReport;
    const run = { start, end: start + 60 * MIN, kwh: [0.125, 0.125, 0.125, 0.125] };
    dev.applianceModel.runs = [run];
    dev.updateApplianceDisplay = async () => {};
    await dev.onApplianceFinished(run);
    assert.deepStrictEqual(run.kwh, [0.5, 0.15, 0.15, 0.15]);
    assert.strictEqual(run.fromGrid, true);
    assert.strictEqual(dev.getApplianceProfile().kwh, 0.95);
    const gap = { start: start + 200 * MIN, end: start + 260 * MIN, kwh: [0.1, 0.1, 0.1, 0.1] };
    assert.strictEqual(dev.gridRunKwh(gap, history), null, 'no grid data');
    const tooBig = history.map((e) => ({ ...e, power: e.time >= start && e.time < start + 60 * MIN ? e.power + 9000 : e.power }));
    const peak = dev.gridRunKwh({ ...run, kwh: [0, 0, 0, 0] }, tooBig);
    assert.ok(peak.every((v) => v <= 0.75), 'clamped at the usual peak of a washer-dryer');
    assert.strictEqual(dev.gridRunKwh({ start, end: start + 15 * MIN, kwh: [0] }, history.map((e) => ({ ...e, power: 300 + live(e.time) }))), null, 'nothing used: not a washer-dryer run');
  });

  await test('ready: cheapest start planned in the next window, cancelled when not ready', async () => {
    const { dev } = device({ smart: homeConnect });
    await dev.linkSmartAppliance();
    assert.strictEqual(dev.smartReady, false);
    await dev.listeners.remote_control_start_allowed(true);
    const plan = dev.appliancePlan;
    assert.ok(plan && plan.byReady);
    const w = dev.readyWindow(plan.createdMs);
    assert.ok(Math.abs(plan.deadline - w.toMs) < 1000, 'start by = ready time minus program length');
    assert.ok(plan.startMs >= Math.max(plan.createdMs, w.fromMs) - 15 * MIN && plan.startMs <= w.toMs);
    assert.deepStrictEqual(dev.windowPlans(Date.now()), []);
    const stale = { ...plan, deadline: plan.createdMs + 60 * MIN };
    dev.appliancePlan = stale;
    const capObj = homeConnect.capabilitiesObj.remote_control_start_allowed;
    Object.assign(capObj, { value: true, lastUpdated: new Date().toISOString() });
    await dev.linkSmartAppliance();
    Object.assign(capObj, { value: false, lastUpdated: undefined });
    assert.ok(dev.appliancePlan !== stale && Math.abs(dev.appliancePlan.deadline - w.toMs) < 5000, 'restart replans a ready plan with the new settings');
    await dev.listeners.remote_control_start_allowed(false);
    assert.strictEqual(dev.appliancePlan, null);
    assert.strictEqual(dev.noNextRunText(), 'appliance_not_ready');
  });

  await test('ready by: finished before the next feasible time, else within the max hours', async () => {
    const { dev } = device({ smart: homeConnect, settings: { smart_ready_by: '09:45, 15:45' } });
    const runMs = dev.getApplianceProfile().durationMin * MIN;
    const evening = at('2026-12-05T18:39:00');
    assert.strictEqual(dev.readyWindow(evening).toMs, at('2026-12-06T09:45:00') - runMs);
    const morning = at('2026-12-06T08:30:00');
    assert.strictEqual(dev.readyWindow(morning).toMs, at('2026-12-06T15:45:00') - runMs, 'too late for 09:45');
    const none = device({ smart: homeConnect, settings: { smart_max_hours: 6 } }).dev;
    assert.strictEqual(none.readyWindow(evening).toMs, evening + 6 * 60 * MIN - runMs);
    const driver = Object.create(ApplianceDriver.prototype);
    driver.homey = { __: (k) => k };
    const parsed = { smart_ready_by: '15:45 9:45' };
    driver.setupParsed(parsed);
    assert.strictEqual(parsed.smart_ready_by, '09:45, 15:45');
    assert.throws(() => driver.setupParsed({ smart_ready_by: '25:00' }));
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

  await test('running signal: run starts at once, low first minutes held, aborted run dropped', async () => {
    const { dev } = device({ smart: homeConnect });
    let meter = 10;
    Object.assign(dev, {
      initReady: true,
      ds: { cmap: { meter_source: 'meter_power' } },
      getCapabilityValue: () => meter,
      saveAppliance: async () => {},
    });
    await dev.linkSmartAppliance();
    const plan = { startMs: Date.now() + 60 * MIN, deadline: Date.now() + 120 * MIN };
    dev.appliancePlan = plan;
    await dev.listeners['bshc_string.progress']('1%');
    const { run } = dev.applianceModel;
    assert.ok(run && Math.abs(run.start - Date.now()) < 1000, 'run started by the signal');
    assert.strictEqual(dev.nextRun().source, 'run');
    let m = dev.applianceModel;
    for (let i = 1; i <= 8; i += 1) {
      ({ model: m } = ApplianceModel.processSample(m, {
        t: run.start + i * MIN, powerW: 5, meterKwh: meter, timezone: TZ, endHoldMin: 5, smartRunning: true,
      }));
    }
    assert.ok(m.run, 'low pump phase does not end the run');
    await dev.listeners['bshc_string.progress']('0%');
    assert.strictEqual(dev.applianceModel.run, null, 'abort drops the run');
    assert.strictEqual(dev.appliancePlan, plan, 'plan kept');
    const blocked = ApplianceModel.processSample(dev.applianceModel, {
      t: Date.now() + MIN, powerW: 500, meterKwh: meter, timezone: TZ, blockStart: dev.smartBlocksStart(Date.now() + MIN),
    });
    const again = ApplianceModel.processSample(blocked.model, {
      t: Date.now() + 2 * MIN, powerW: 500, meterKwh: meter, timezone: TZ, blockStart: dev.smartBlocksStart(Date.now() + 2 * MIN),
    });
    assert.strictEqual(again.model.run, null, 'drain pump after abort starts no run');
    await dev.listeners['bshc_string.progress']('2%');
    meter += 0.06;
    dev.applianceModel.run.slots = [0.06];
    await dev.listeners['bshc_string.progress']('100%');
    assert.ok(dev.applianceModel.run, 'a run that used energy ends by power, not by the signal');
    const runStart = dev.smartRunStart;
    await dev.listeners['bshc_string.progress']('50%');
    assert.strictEqual(dev.smartRunStart, runStart, 'resume after a pause keeps the run start');
    await dev.listeners['bshc_string.progress']('100%');
    assert.strictEqual(dev.smartEndedNow(), true, 'program end reported');
    const live = dev.applianceModel;
    const t0 = live.run.lastTm + MIN;
    const pump = ApplianceModel.processSample(live, {
      t: t0, powerW: 200, meterKwh: meter, timezone: TZ, smartEnded: true,
    });
    assert.ok(pump.model.run, 'drain pump still running: run goes on');
    const done = ApplianceModel.processSample(pump.model, {
      t: t0 + MIN, powerW: 2, meterKwh: meter + 0.01, timezone: TZ, smartEnded: true,
    });
    assert.strictEqual(done.event, 'finished', 'low power after the end signal ends the run at once');
    const held = ApplianceModel.processSample(pump.model, {
      t: t0 + MIN, powerW: 2, meterKwh: meter + 0.01, timezone: TZ,
    });
    assert.ok(held.model.run, 'without the end signal the run waits for the hold');
    assert.strictEqual(ApplianceCaps.isEndValue('Paused'), false, 'a pause is no end');
    assert.strictEqual(ApplianceCaps.isEndValue('End of cycle'), true);
    assert.strictEqual(ApplianceCaps.isEndValue(null), false, 'unknown is no end');
  });

  if (failed) process.exitCode = 1;
  console.log(failed ? `${failed} failed` : 'all passed');
})().catch((err) => {
  console.log(err);
  process.exitCode = 1;
});
