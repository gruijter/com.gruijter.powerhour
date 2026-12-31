/* eslint-disable no-console, max-classes-per-file */

'use strict';

// A battery group: each battery within its own power, one minimum profit for all.
// Run: node test/cases/battery_group.js

const assert = require('assert');
const Module = require('module');

const load = Module._load;
Module._load = function stub(request, ...rest) {
  if (request === 'homey') return { Device: class {}, Driver: class {}, App: class {} };
  return load.call(this, request, ...rest);
};
const light = require('../../lib/strategies/LightPlanner');
const lp = require('../../lib/strategies/PrecisePlanner');
const BatteryPlan = require('../../lib/helpers/BatteryPlan');
const SettingsView = require('../../lib/helpers/SettingsView');
const BatFlows = require('../../lib/flows/BatFlows');
const BatDevice = require('../../drivers/battery/device');
const BatDriver = require('../../drivers/battery/driver');

SettingsView.update = async () => {};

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

const N = 96;
const speeds = (power) => [{ power, eff: 0.93 }, { power: power / 2, eff: 0.96 }];
const bat = (soc, batCapacity, chargeW, dischargeW) => ({
  soc, batCapacity, chargeSpeeds: speeds(chargeW), dischargeSpeeds: speeds(dischargeW), idleW: 0, wear: 0, cycles: 0,
});
const bats = [bat(49, 26, 2200, 1700), bat(0, 5, 6000, 6000), bat(100, 5.5, 2200, 1800), bat(53, 5, 2200, 1700)];
const dearFrom = 40;
const options = (over = {}) => {
  const prices = Array.from({ length: N }, (_, i) => (i >= dearFrom && i < 72 ? 0.4 : 0.26));
  return {
    prices,
    exportPrices: prices.map((p) => p - 0.13),
    net: prices.map(() => ({
      surplusW: 0, deficitW: 4980, usableSurplusW: 0, usableDeficitW: 4980,
    })),
    priceInterval: 15,
    minPriceDelta: 0.01,
    batteries: bats,
    ...over,
  };
};
const maxW = (b, dir) => Math.max(...b[dir].map((s) => s.power));

const deviceFor = (id, minProfit, driver, over = {}) => {
  const settings = { minProfit, groupPlan: true, batterySplit: 'efficient' };
  const store = {};
  const d = Object.assign(Object.create(BatDevice.prototype), {
    settings,
    store,
    getStoreValue: (key) => store[key],
    setStoreValue: async (key, value) => {
      store[key] = value;
    },
    changes: [],
    soc: 50,
    initTm: 1,
    pricesUpdatedTm: 1,
    pricesNextHours: [0.3, 0.2],
    timeZone: 'UTC',
    homey: { clock: { getTimezone: () => 'UTC' }, app: {}, setTimeout: () => {} },
    driver,
    getData: () => ({ id }),
    getName: () => id,
    getSettings: () => settings,
    setSettings: async (o) => {
      Object.assign(settings, o);
      d.changes.push(o);
    },
    getAvailable: () => true,
    getBatteryMode: () => 'smart',
    calibrationActive: () => false,
    planIntervalMin: () => 15,
    log: () => {},
    error: (err) => {
      throw err;
    },
    ...over,
  });
  return d;
};
const groupOf = (...profits) => {
  const driver = Object.create(BatDriver.prototype);
  const devices = profits.map((p, i) => deviceFor(`b${i}`, p, driver));
  driver.getDevices = () => devices;
  return { driver, devices };
};
const profitsOf = (devices) => devices.map((d) => d.settings.minProfit);

(async () => {
  for (const [name, planner] of [['light', light], ['LP', lp]]) {
    await test(`${name}: no battery gets more than its own discharge power when the others are empty`, () => {
      ['efficient', 'balanced', 'equal'].forEach((batterySplit) => {
        const plans = planner.planEach(options({ batterySplit }));
        plans.forEach((p, i) => Object.values(p).forEach((s, t) => {
          assert.ok(-s.power <= maxW(bats[i], 'dischargeSpeeds') + 1, `${batterySplit}, battery ${i}, slot ${t}: ${s.power} W`);
        }));
        assert.ok(Object.values(plans[0]).some((s) => s.power < -1000), 'the large battery is used');
      });
    });

    await test(`${name}: nor more than its own charge power when the others are full`, () => {
      const prices = Array.from({ length: N }, (_, i) => (i < 24 ? 0.05 : 0.4));
      const full = [bat(5, 26, 2200, 1700), bat(100, 5, 6000, 6000), bat(100, 5.5, 2200, 1800)];
      const plans = planner.planEach(options({ prices, exportPrices: prices.map((p) => p - 0.02), batteries: full }));
      plans.forEach((p, i) => Object.values(p).forEach((s, t) => {
        assert.ok(s.power <= maxW(full[i], 'chargeSpeeds') + 1, `battery ${i}, slot ${t}: ${s.power} W`);
      }));
      assert.ok(Object.values(plans[0]).some((s) => s.power > 1000), 'the large battery charges');
    });
  }

  await test('running direction: also with a source that does not repeat a steady value', () => {
    const now = Date.now();
    const dir = (over) => Object.assign(Object.create(BatDevice.prototype), over).runningDir();
    const old = now - 20 * 60 * 1000;
    assert.strictEqual(dir({ lastActiveTm: old, lastActiveDir: 1, lastReportW: 2200 }), 1);
    assert.strictEqual(dir({ lastActiveTm: old, lastActiveDir: -1, lastReportW: -800 }), -1);
    assert.strictEqual(dir({ lastActiveTm: old, lastActiveDir: 1, lastReportW: 5 }), 0, 'stopped long ago');
    assert.strictEqual(dir({ lastActiveTm: now, lastActiveDir: 1, lastReportW: 0 }), 1, 'stopped just now');
    assert.strictEqual(dir({}), 0);
  });
  await test('light: what a battery can not deliver in time stays in it', () => {
    const plan = Object.values(light.planEach(options({ allowGridCharge: false }))[0]);
    const outKwh = plan.reduce((a, s) => a + (Math.max(0, -s.power) * s.duration) / 60000, 0);
    const usedKwh = ((49 - plan[N - 1].soc) / 100) * 26;
    assert.ok(outKwh > 5 && usedKwh > outKwh && usedKwh < outKwh / 0.85, `${outKwh.toFixed(2)} kWh out, ${usedKwh.toFixed(2)} kWh from the battery`);
  });

  await test('group plan: different minimum profits give one shared plan', () => {
    const { devices } = groupOf(0.08, 0.01, 0.3);
    const asked = [];
    devices.forEach((d) => {
      d.buildPlanOptions = (minPriceDelta) => {
        asked.push(minPriceDelta);
        return options({ minPriceDelta, batteries: [bat(80, 10, 2200, 1700), bat(80, 5, 2200, 1800), bat(80, 5, 2200, 1700)] });
      };
      d.planSocToReal = (v) => v;
    });
    const plans = devices.map((d) => BatteryPlan.planInput(d, d.settings.minProfit).solve());
    assert.deepStrictEqual(asked, [0.08]);
    for (let t = 0; t < N; t += 1) {
      const outW = -plans.reduce((a, p) => a + p[t].power, 0);
      assert.ok(outW <= 4980 + 1, `slot ${t}: ${outW} W for 4980 W home use`);
    }
  });

  await test('restart: all batteries take over the minimum profit of the first one, whatever the order', async () => {
    for (const order of [[0, 1, 2], [2, 1, 0], [1, 2, 0]]) {
      const { devices } = groupOf(0.08, 0.01, 0.3);
      for (const i of order) await devices[i].joinGroup();
      assert.deepStrictEqual(profitsOf(devices), [0.08, 0.08, 0.08], `order ${order}`);
    }
  });

  await test('a battery that joins later takes over the group value, also with the first id', async () => {
    const { driver, devices } = groupOf(0.08, 0.08);
    for (const d of devices) await d.joinGroup();
    const added = deviceFor('a0', 0.025, driver);
    driver.getDevices = () => [...devices, added];
    await added.joinGroup();
    assert.deepStrictEqual(profitsOf([added, ...devices]), [0.08, 0.08, 0.08]);
  });

  await test('settings and flow: a new minimum profit goes to the whole group, not to a battery outside it', async () => {
    const { driver, devices } = groupOf(0.1, 0.1, 0.1);
    devices[2].settings.groupPlan = false;
    devices[0].lastPlanKey = 'old';
    await driver.syncMinProfit(devices[1], 0.05);
    assert.deepStrictEqual(profitsOf(devices), [0.05, 0.1, 0.1]);
    assert.strictEqual(devices[0].lastPlanKey, null, 'plans again');

    const flows = Object.assign(Object.create(BatFlows.prototype), { device: devices[1] });
    devices[1].replanGroup = async () => {};
    await flows.set_battery_cost({ cost: 'profit', value: 0.07 });
    assert.deepStrictEqual(profitsOf(devices), [0.07, 0.07, 0.1]);
    flows.device = devices[0];
    await flows.syncMinProfit(0.02);
    assert.deepStrictEqual(profitsOf(devices), [0.02, 0.02, 0.1]);
    flows.device = devices[1];

    await flows.set_battery_cost({ cost: 'wear', value: 0.03 });
    assert.strictEqual(devices[0].settings.wearCost, undefined, 'wear stays per battery');

    Object.assign(flows, { device: devices[2] });
    devices[2].replanGroup = async () => {};
    await flows.set_battery_cost({ cost: 'profit', value: 0.5 });
    assert.deepStrictEqual(profitsOf(devices), [0.02, 0.02, 0.5]);
  });

  await test('device settings: a changed minimum profit goes to the group', async () => {
    const { devices } = groupOf(0.1, 0.1);
    const oldSettings = { ...devices[0].settings };
    await devices[0].onSettings({ oldSettings, newSettings: { ...oldSettings, minProfit: 0.04 }, changedKeys: ['minProfit'] });
    assert.strictEqual(devices[1].settings.minProfit, 0.04);
  });

  await test('old ROI cards: only those of the first battery set the group value, and only its first card', async () => {
    const { devices } = groupOf(0.2, 0.2);
    const planned = [];
    const flowsFor = (device, deltas) => {
      device.homey.app = { new_roi_strategy: { getArgumentValues: async () => deltas.map((minPriceDelta) => ({ minPriceDelta })) } };
      return Object.assign(Object.create(BatFlows.prototype), {
        device,
        planTokens: async () => {
          planned.push(profitsOf(devices));
          return null;
        },
        triggerPlanPowerFlow: async () => {},
      });
    };
    const a = flowsFor(devices[0], [0.1, 0.03]);
    const b = flowsFor(devices[1], [0.05]);
    await Promise.all([a.triggerNewPlanFlow({ quick: true }), b.triggerNewPlanFlow({ quick: true })]);
    await b.find_roi_strategy({ minPriceDelta: 0.05 });
    assert.deepStrictEqual(profitsOf(devices), [0.1, 0.1]);
    assert.strictEqual(planned.length, 4);
    assert.ok(devices.every((d) => d.changes.length === 1), 'set once');

    devices[1].settings.groupPlan = false;
    await b.find_roi_strategy({ minPriceDelta: 0.05 });
    assert.deepStrictEqual(profitsOf(devices), [0.1, 0.05], 'outside the group its own card counts');
  });

  await test('flow with the value this battery already has: still goes to the group', async () => {
    const { devices } = groupOf(0.1, 0.05);
    let replans = 0;
    devices[1].replanGroup = async () => {
      replans += 1;
    };
    const flows = Object.assign(Object.create(BatFlows.prototype), { device: devices[1] });
    await flows.set_battery_cost({ cost: 'profit', value: 0.05 });
    assert.deepStrictEqual(profitsOf(devices), [0.05, 0.05]);
    assert.strictEqual(replans, 1);
    await flows.set_battery_cost({ cost: 'profit', value: 0.05 });
    assert.strictEqual(replans, 1, 'nothing changed: no new plan');
  });

  await test('repair: the other batteries plan again after the value is saved', async () => {
    const { devices } = groupOf(0.1, 0.1);
    const [a, b] = devices;
    const timers = [];
    const replanned = [];
    a.homey.setTimeout = (fn, ms) => timers.push({ fn, ms });
    devices.forEach((d) => {
      d.replan = async () => replanned.push([d.getName(), ...profitsOf(devices)]);
    });
    const oldSettings = { ...a.settings };
    await a.onSettings({ oldSettings, newSettings: { ...oldSettings, minProfit: 0.04 }, changedKeys: ['minProfit'] });
    a.restartDevice = async () => {};
    assert.deepStrictEqual(replanned, [], 'not before it is saved');
    a.settings.minProfit = 0.04;
    b.lastPlanKey = 'old';
    const late = timers.filter((x) => x.ms > 0);
    assert.strictEqual(late.length, 1);
    late[0].fn();
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    assert.deepStrictEqual(replanned, [['b1', 0.04, 0.04]]);
    assert.strictEqual(b.lastPlanKey, null);
  });

  await test('changed in mode device: goes to the group on return, unless the group got a newer value', async () => {
    const outside = async () => {
      const { driver, devices } = groupOf(0.05, 0.05);
      const mode = { b0: 'smart', b1: 'smart' };
      devices.forEach((d) => {
        d.getBatteryMode = () => mode[d.getName()];
        d.replanGroup = async () => {};
      });
      for (const d of devices) await d.joinGroup();
      mode.b1 = 'device';
      devices[1].groupJoined = false;
      return { driver, devices, mode };
    };
    const back = async ({ devices, mode }) => {
      mode.b1 = 'smart';
      await devices[1].joinGroup();
      assert.ok(!devices[1].store.minProfitChanged);
      return profitsOf(devices);
    };
    const flowOf = (device) => Object.assign(Object.create(BatFlows.prototype), { device });

    const byFlow = await outside();
    await flowOf(byFlow.devices[1]).set_battery_cost({ cost: 'profit', value: 0.1 });
    assert.deepStrictEqual(profitsOf(byFlow.devices), [0.05, 0.1]);
    assert.deepStrictEqual(await back(byFlow), [0.1, 0.1]);

    const byRepair = await outside();
    const b = byRepair.devices[1];
    await b.onSettings({ oldSettings: { ...b.settings }, newSettings: { ...b.settings, minProfit: 0.1 }, changedKeys: ['minProfit'] });
    b.settings.minProfit = 0.1;
    assert.deepStrictEqual(await back(byRepair), [0.1, 0.1]);

    const newer = await outside();
    await flowOf(newer.devices[1]).set_battery_cost({ cost: 'profit', value: 0.1 });
    await flowOf(newer.devices[0]).set_battery_cost({ cost: 'profit', value: 0.02 });
    assert.deepStrictEqual(await back(newer), [0.02, 0.02]);

    const unchanged = await outside();
    unchanged.devices[0].settings.minProfit = 0.02;
    assert.deepStrictEqual(await back(unchanged), [0.02, 0.02]);
  });

  console.log(failed ? `\n${failed} failed` : '\nall ok');
  process.exitCode = failed ? 1 : 0;
})().catch((err) => {
  console.log(err);
  process.exitCode = 1;
});
