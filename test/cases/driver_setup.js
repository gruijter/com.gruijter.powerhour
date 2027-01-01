/* eslint-disable no-console */

'use strict';

// Unit cases for the battery, EV charger and solar settings in the setup view (lib/helpers/PairSetup.js
// with lib/helpers/DriverSetupSettings.json), and the advanced fields of the price setup.
// Run: node test/cases/driver_setup.js

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');

const origLoad = Module._load;
Module._load = function load(request, ...rest) {
  if (request === 'homey') {
    class Base {}
    return {
      Device: Base, Driver: Base, App: Base, SimpleClass: Base, env: {},
    };
  }
  return origLoad.call(this, request, ...rest);
};
const PairSetup = require('../../lib/helpers/PairSetup');
const DriverSetupSettings = require('../../lib/helpers/DriverSetupSettings.json');
const BatteryDriver = require('../../drivers/battery/driver');
const BatteryDevice = require('../../drivers/battery/device');
const EvDriver = require('../../drivers/evCharger/driver');
const SolarDriver = require('../../drivers/solar/driver');
const GasDriver = require('../../drivers/gas/driver');
const HeatDriver = require('../../drivers/heat/driver');
const HeatDevice = require('../../drivers/heat/device');
const SumDevice = require('../../lib/genericDeviceDrivers/generic_sum_device');
const GridDriver = require('../../drivers/grid/driver');
const GridDevice = require('../../drivers/grid/device');
const BatteryControl = require('../../lib/strategies/BatteryControl');
const PowerDriver = require('../../drivers/power/driver');
const PriceDriver = require('../../drivers/price/driver');
const PriceSetup = require('../../lib/helpers/PriceSetup');
const PriceFormula = require('../../lib/PriceFormula');
const manifest = require('../../app.json');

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

// The driver with its real ds (onInit without the base class and polling).
const fakeDriver = async (Driver, { devices = [], evChargers = 0, grid = null } = {}) => {
  const driver = Object.create(Driver.prototype);
  const price = { getName: () => 'NL', getSettings: () => ({ tariff_update_group: 1, commodity: 'power' }) };
  Object.assign(driver, {
    homey: {
      __: (key) => key,
      i18n: { getLanguage: () => 'en' },
      on: () => {},
      clock: { getTimezone: () => 'Europe/Amsterdam' },
      geolocation: { getLatitude: () => 52.37, getLongitude: () => 4.9 },
      drivers: {
        getDriver: (id) => {
          if (id === 'grid' && grid) return { getDevices: () => [grid] };
          return { getDevices: () => (id === 'evCharger' ? new Array(evChargers).fill({}) : [price]) };
        },
      },
      app: { manifest },
    },
    log: () => {},
    error: () => {},
    getDevices: () => devices,
    setupRoles: async () => null,
  });
  let base = Object.getPrototypeOf(Driver.prototype);
  for (let up = base; up; up = Object.getPrototypeOf(up)) if (Object.prototype.hasOwnProperty.call(up, 'onInit')) base = up;
  const { onInit } = base;
  base.onInit = async () => {};
  await Driver.prototype.onInit.call(driver);
  base.onInit = onInit;
  return driver;
};

const session = () => {
  const handlers = {};
  return {
    handlers,
    setHandler: (name, fn) => {
      handlers[name] = fn;
    },
  };
};

// A battery paired from a source with history: its capacity and powers proposed.
const SPECS = { batCapacity: 5, chargePower: 2200, dischargePower: 1800 };
const batteryDriver = async (opts) => {
  const driver = await fakeDriver(BatteryDriver, opts);
  driver.setupProposals = async () => SPECS;
  return driver;
};

const pairView = async (driver, settings = {}) => {
  const s = session();
  PairSetup.registerPair(driver, s, async () => []);
  s.handlers.list_devices_selection([{
    name: 'Src', settings: { tariff_update_group: 1, homey_device_id: 'src', ...settings }, store: {},
  }]);
  return { view: await s.handlers.setup_get(), handlers: s.handlers };
};

const byId = (view, id) => view.settings.find((s) => s.id === id);
const values = (view, over = {}) => ({
  settings: { ...Object.fromEntries(view.settings.map((s) => [s.id, s.value])), ...over },
});

// Every setting moved out of a manifest: no longer there, defined for the setup view.
const manifestIds = (driverId) => {
  const ids = [];
  const walk = (list) => (list || []).forEach((s) => (s.children ? walk(s.children) : ids.push(s.id)));
  walk(manifest.drivers.find((d) => d.id === driverId).settings);
  return ids;
};

(async () => {
  await test('moved settings are out of the manifest, with all 13 languages', async () => {
    const langs = ['en', 'nl', 'de', 'fr', 'it', 'sv', 'no', 'es', 'da', 'pl', 'ru', 'ar', 'ko'];
    Object.entries(DriverSetupSettings).forEach(([driverId, defs]) => {
      const left = manifestIds(driverId);
      Object.entries(defs).forEach(([id, def]) => {
        assert.ok(!left.includes(id), `${driverId}.${id} still in the manifest`);
        ['label', 'info'].filter((key) => def[key]).forEach((key) => {
          langs.forEach((lang) => assert.ok(def[key][lang] !== undefined, `${driverId}.${id}.${key}.${lang}`));
        });
      });
    });
  });

  await test('battery: steps, calibration only with control', async () => {
    const { view } = await pairView(await batteryDriver());
    assert.deepStrictEqual(view.steps.map((s) => s.id), ['battery', 'control', 'wear', 'price', 'plan', 'grid_limits', 'advanced']);
    // Pairing asks the battery, its control and the price: the other steps hidden, their defaults sent back.
    assert.deepStrictEqual(view.steps.filter((s) => s.hidden).map((s) => s.id), ['wear', 'plan', 'grid_limits', 'advanced']);
    assert.strictEqual(byId(view, 'fuseProtection').value, true);
    assert.strictEqual(byId(view, 'peakShaving').value, false);
    assert.strictEqual(byId(view, 'selfUseGrid').value, true, 'new battery: cheap top-up on');
    const driver = await batteryDriver();
    assert.strictEqual(driver.setupValue('selfUseGrid', true, {}, { device: {}, settings: {} }), false, 'existing battery: off');
    assert.strictEqual(driver.setupValue('selfUseGrid', true, {}, { device: {}, settings: { selfUseGrid: true } }), true);
    assert.strictEqual(byId(view, 'minProfit').step, 'wear');
    assert.strictEqual(byId(view, 'tariff_type').step, 'advanced');
    assert.strictEqual(byId(view, 'wearCalc').step, 'wear');
    assert.strictEqual(byId(view, 'chargePower').step, 'battery');
    assert.strictEqual(byId(view, 'show_chart'), undefined);
    assert.strictEqual(byId(view, 'batCapacity').value, 5);
    assert.ok(byId(view, 'wearCost').info.startsWith('What a kWh'));
    assert.deepStrictEqual(byId(view, 'calibrateDays').showIf, { id: 'batteryControl', value: true });
    assert.strictEqual(byId(view, 'chartShowSoc').step, 'advanced');
  });

  await test('battery: cheap top-up is one choice for the group', async () => {
    const make = (selfUseGrid) => {
      const d = Object.assign(Object.create(BatteryDevice.prototype), {
        settings: { selfUseGrid, batterySplit: 'efficient', precisePlanning: false }, getSettings: () => d.settings, error: () => {},
      });
      d.setSettings = async (x) => Object.assign(d.settings, x);
      return d;
    };
    const joined = make(true);
    await joined.adoptGroupSettings(make(false));
    assert.strictEqual(joined.topUp(), false);
    await joined.adoptGroupSettings(make(true));
    assert.strictEqual(joined.topUp(), true);
    assert.strictEqual(make(undefined).topUp(), false);
  });

  await test('battery: a power in kW is refused, when pairing and in Repair', async () => {
    const driver = await batteryDriver();
    const { view, handlers } = await pairView(driver);
    await assert.rejects(handlers.setup_set(values(view, { chargePower: '12' })), /error_setup_bat_watt/);
    await assert.rejects(handlers.setup_set(values(view, { dischargePower: '12' })), /error_setup_bat_watt/);
    await handlers.setup_set(values(view, { chargePower: '100', dischargePower: '12000' }));
    const base = { tariff_update_group: 1, homey_device_id: 'src', ...SPECS };
    const dev = { settings: base };
    await assert.rejects(PairSetup.parseSetup(driver, dev, base, { settings: { chargePower: '12' } }, true), /error_setup_bat_watt/);
  });

  await test('a step with only a text still gets a page of its own', async () => {
    const html = fs.readFileSync(path.join(__dirname, '../../drivers/battery/repair/setup.html'), 'utf8');
    const logic = html.slice(html.indexOf('const paginate = '), html.indexOf('const showPage = '));
    const run = (stepBlocks) => {
      const steps = Object.keys(stepBlocks).map((id) => ({ id, hidden: id === 'hidden' }));
      const make = new Function('steps', 'blocks', `let pages = []; let page = 0; let shows = 0; const document = {}; const root = {}; const stepShown = (st) => !st.hidden; const showOnly = () => {}; const fits = () => true; const showPage = () => { if (!pages[page]) throw Error('no page'); shows += 1; }; ${logic}; paginate(); paginate(); return { pages, page, shows };`); // eslint-disable-line no-new-func
      return make(steps, (st) => stepBlocks[st.id]);
    };
    const empty = run({ hidden: ['x'], control: [] });
    assert.deepStrictEqual(empty.pages.map((p) => [p.step.id, p.list]), [['control', []]]);
    assert.strictEqual(empty.page, 0);
    assert.strictEqual(empty.shows, 2);
    assert.deepStrictEqual(run({ control: [], price: ['a'] }).pages.map((p) => p.step.id), ['price'], 'skipped when other steps have fields');
  });

  await test('battery control: the setpoint can be picked, or the view says control is not possible', async () => {
    const html = fs.readFileSync(path.join(__dirname, '../../drivers/battery/repair/setup.html'), 'utf8');
    const logic = html.slice(html.indexOf('const roleUsed = '), html.indexOf('const showDependent = '));
    // The show/hide rules of the real view, with the fields as plain values.
    const visible = (view, fields = {}) => {
      const field = (id) => {
        const role = id.startsWith('role_') && view.roles.items.find((r) => `role_${r.key}` === id);
        if (role) return { value: fields[id] || role.selected };
        const s = view.settings.find((x) => `set_${x.id}` === id);
        const value = s && (id in fields ? fields[id] : s.value);
        return s ? { value, checked: value } : null;
      };
      const make = new Function('root', 'roleItems', 'settingDefs', 'input', `${logic}; return { roleShown, shown };`); // eslint-disable-line no-new-func
      const { roleShown, shown } = make({ querySelector: (q) => field(q.slice(1)) }, view.roles.items, view.settings, (id) => field(`set_${id}`));
      return [...view.roles.items.filter((r) => r.step === 'control' && roleShown(r)).map((r) => r.key),
        ...view.settings.filter((s) => s.id === 'batteryControl' && shown(s)).map((s) => s.id)];
    };
    const cap = (units, extra = {}) => ({
      value: 0, units, type: 'number', title: 'x', ...extra,
    });
    const viewOf = async (extra, stored = null) => {
      const driver = await batteryDriver();
      delete driver.setupRoles;
      const capabilitiesObj = { measure_battery: cap('%'), measure_power: cap('W'), ...extra };
      driver._setupSourceDevice = async () => ({
        id: 'src', name: 'Bat', class: 'battery', capabilities: Object.keys(capabilitiesObj), capabilitiesObj,
      });
      const pair = (await pairView(driver)).view;
      const s = session();
      PairSetup.registerRepair(driver, s, {
        getName: () => 'Bat', getSettings: () => ({ tariff_update_group: 1, homey_device_id: 'src', ...SPECS }), getStoreValue: (k) => (k === 'sourceCaps' ? stored : null),
      }, async () => [], []);
      return [pair, await s.handlers.setup_get()];
    };
    const textOf = (view) => view.steps.find((st) => st.id === 'control').text;
    const W = { setable: true };

    for (const view of await viewOf({ target_power: cap('W', W) })) {
      assert.deepStrictEqual(visible(view), ['batteryControl'], 'standard: only the tick box');
      assert.deepStrictEqual(visible(view, { set_batteryControl: true }), ['setpoint', 'setpointSign', 'batteryControl']);
      assert.ok(!textOf(view).includes('setup_no_control'));
    }
    for (const view of await viewOf({ 'vendor_power.set': cap('W', W) })) {
      assert.deepStrictEqual(visible(view), ['setpoint'], 'own setpoint: can be picked');
      assert.deepStrictEqual(visible(view, { role_setpoint: 'vendor_power.set' }), ['setpoint', 'batteryControl'], 'then the tick box');
    }
    const [, none] = await viewOf({ target_power: cap('W', W) }, { sourceId: 'src', caps: { setpoint: 'none' } });
    assert.deepStrictEqual(visible(none), ['setpoint'], 'set to none before: can be picked again');
    for (const view of await viewOf({})) {
      assert.deepStrictEqual(visible(view), [], 'no setpoint: nothing to choose');
      assert.strictEqual(textOf(view), 'repair.setup_no_control');
    }
  });

  await test('battery: no history, capacity and powers start empty and must be filled in', async () => {
    const { view, handlers } = await pairView(await fakeDriver(BatteryDriver));
    ['batCapacity', 'chargePower', 'dischargePower'].forEach((id) => assert.strictEqual(byId(view, id).value, ''));
    await assert.rejects(handlers.setup_set(values(view)), /error_setup_bat_specs/);
    const { device } = await handlers.setup_set(values(view, { batCapacity: '9.6', chargePower: '3000', dischargePower: '3000' }));
    assert.strictEqual(device.settings.batCapacity, 9.6);
  });

  await test('battery: with a capacity tariff pairing limits peaks without asking', async () => {
    const grid = { getImportHeadroomW: () => null, peakConfig: { pricePerKw: 5, steps: [], preset: 'custom' } };
    const { view, handlers } = await pairView(await batteryDriver({ grid }));
    assert.strictEqual(view.steps.find((s) => s.id === 'grid_limits').hidden, true);
    ['batteryPhase', 'calibrateDays'].forEach((id) => assert.ok(view.steps.find((s) => s.id === byId(view, id).step).hidden, id));
    assert.strictEqual(byId(view, 'peakShaving').value, true);
    assert.strictEqual(byId(view, 'peakReservePct').value, 10);
    const { device } = await handlers.setup_set(values(view));
    assert.strictEqual(device.settings.peakShaving, true);
    assert.strictEqual(device.settings.peakReservePct, 10);
    // No tariff set on the grid device: as without one.
    const none = { getImportHeadroomW: () => null, peakConfig: { pricePerKw: 0, steps: [], preset: 'custom' } };
    const plain = (await pairView(await batteryDriver({ grid: none }))).view;
    assert.strictEqual(plain.steps.find((s) => s.id === 'grid_limits').hidden, true);
    assert.strictEqual(byId(plain, 'peakShaving').value, false);
  });

  await test('battery: the minimum profit of a new battery is a share of the mean price', async () => {
    const driver = await batteryDriver();
    driver.pricesNextHours = { 1: [0.2, 0.3, 0.25], 2: [1.4, 1.8] };
    let { view, handlers } = await pairView(driver);
    let { device } = await handlers.setup_set(values(view));
    assert.strictEqual(device.settings.minProfit, 0.025);
    assert.strictEqual(device.store.minProfitAuto, undefined);
    assert.strictEqual(driver.defaultMinProfit(2), 0.16); // another currency
    // No prices yet: from the first ones.
    driver.pricesNextHours = {};
    ({ view, handlers } = await pairView(driver));
    ({ device } = await handlers.setup_set(values(view)));
    assert.strictEqual(device.settings.minProfit, 0);
    assert.strictEqual(device.store.minProfitAuto, true);
    const battery = (settings) => {
      const set = [];
      const store = { minProfitAuto: true };
      const bat = Object.assign(Object.create(BatteryDevice.prototype), {
        driver,
        set,
        store,
        getSettings: () => ({ ...settings, ...Object.assign({}, ...set) }),
        setSettings: async (v) => set.push(v),
        getStoreValue: (key) => store[key],
        setStoreValue: async (key, v) => {
          store[key] = v;
        },
        getName: () => 'Bat',
        log: () => {},
      });
      return bat;
    };
    const bat = battery(device.settings);
    await bat.applyAutoMinProfit();
    assert.deepStrictEqual(bat.set, []);
    assert.strictEqual(bat.store.minProfitAuto, true);
    driver.pricesNextHours = { 1: [0.2, 0.3, 0.25] };
    await bat.applyAutoMinProfit();
    await bat.applyAutoMinProfit();
    assert.deepStrictEqual(bat.set, [{ minProfit: 0.025 }]);
    assert.strictEqual(bat.store.minProfitAuto, false);
    // Set by the user before the first prices: kept.
    const own = battery({ ...device.settings, minProfit: 0.05 });
    await own.applyAutoMinProfit();
    assert.deepStrictEqual(own.set, []);
    assert.strictEqual(own.store.minProfitAuto, false);
  });

  await test('battery: a standard battery is only asked its setpoint when pairing', async () => {
    const cap = (units, extra = {}) => ({
      value: 0, units, type: 'number', title: 'x', ...extra,
    });
    const source = {
      id: 'src',
      name: 'Bat',
      class: 'battery',
      capabilities: ['measure_battery', 'measure_power', 'target_power'],
      capabilitiesObj: { measure_battery: cap('%'), measure_power: cap('W'), target_power: cap('W', { setable: true }) },
    };
    const withSource = async (src) => {
      const driver = await batteryDriver();
      delete driver.setupRoles;
      driver._setupSourceDevice = async () => src;
      return driver;
    };
    let { view } = await pairView(await withSource(source));
    assert.deepStrictEqual(view.roles.items.map((r) => r.key), ['setpoint', 'setpointSign']);
    // No mode capability: the battery's own app is set to external control by hand.
    assert.ok(byId(view, 'batteryControl').info.endsWith('repair.setup_bat_external'));
    // Not Homey's standard (a vendor's capabilities): all roles asked.
    const vendor = {
      ...source,
      class: 'other',
      capabilities: ['measure_battery', 'measure_power.battery'],
      capabilitiesObj: { measure_battery: cap('%'), 'measure_power.battery': cap('W') },
    };
    ({ view } = await pairView(await withSource(vendor)));
    assert.ok(view.roles.items.some((r) => r.key === 'soc') && view.roles.items.some((r) => r.key === 'sign'));
  });

  await test('battery: EV and group settings only when they apply', async () => {
    let { view } = await pairView(await batteryDriver());
    assert.strictEqual(byId(view, 'dischargeToEv'), undefined);
    assert.strictEqual(byId(view, 'groupPlan'), undefined);
    const other = { getSettings: () => ({ homey_device_id: 'other' }) };
    ({ view } = await pairView(await batteryDriver({ devices: [other], evChargers: 1 })));
    assert.strictEqual(byId(view, 'dischargeToEv').value, true);
    assert.strictEqual(byId(view, 'groupPlan').value, true);
    // Repairing the only battery (same source): no group.
    const self = { getSettings: () => ({ homey_device_id: 'src' }) };
    ({ view } = await pairView(await batteryDriver({ devices: [self] })));
    assert.strictEqual(byId(view, 'groupPlan'), undefined);
  });

  await test('battery: values are parsed into the new device', async () => {
    const driver = await batteryDriver();
    const { view, handlers } = await pairView(driver);
    const { device } = await handlers.setup_set(values(view, { batteryControl: true, calibrateDays: '3', peakReservePct: '150' }));
    assert.strictEqual(device.settings.calibrateDays, 3);
    assert.strictEqual(device.settings.peakReservePct, 90);
    assert.strictEqual(device.settings.batteryControl, true);
  });

  await test('battery: wear helper fills in the wear cost, which stays editable', async () => {
    const driver = await batteryDriver();
    const { view, handlers } = await pairView(driver);
    assert.strictEqual(byId(view, 'wearCost').showIf, undefined);
    assert.deepStrictEqual(byId(view, 'wearCycles').showIf, { id: 'wearCalc', value: true });
    assert.deepStrictEqual(view.calc, ['wearCalc', 'batCapacity', 'wearPurchasePrice', 'wearCycles']);
    // 3000 / (5 kWh x 6000 cycles x 0.85 average capacity)
    const settings = {
      wearCalc: true, batCapacity: '5', wearPurchasePrice: '3000', wearCycles: '6000',
    };
    assert.deepStrictEqual(await handlers.setup_calc({ settings }), { wearCost: 0.1176 });
    assert.deepStrictEqual(await handlers.setup_calc({ settings: { ...settings, wearCalc: false } }), {});
    assert.deepStrictEqual(await handlers.setup_calc({ settings: { ...settings, wearPurchasePrice: '' } }), {});
    // An edited wear cost is kept.
    const { device } = await handlers.setup_set(values(view, { ...settings, wearCost: '0.09' }));
    assert.strictEqual(device.settings.wearCost, 0.09);
    assert.strictEqual(device.settings.wearPurchasePrice, 3000);
  });

  await test('ev charger: charge levels, fixed price only with "fixed", order checked', async () => {
    const driver = await fakeDriver(EvDriver);
    const { view, handlers } = await pairView(driver);
    assert.ok(!view.steps.some((s) => s.id === 'levels'));
    assert.strictEqual(byId(view, 'reserveSoc').step, 'car');
    assert.strictEqual(byId(view, 'reserveSoc').value, 30);
    assert.ok(!view.settings.some((s) => s.id.startsWith('show_')));
    const shown = view.steps.filter((s) => !s.hidden).map((s) => s.id);
    assert.deepStrictEqual(shown.filter((id) => id !== 'device'), ['car', 'ev_price']);
    ['floorSoc', 'reserveHours', 'carStartCharge', 'cheapCharge', 'cheapPrice', 'maxPrice', 'solarGridPower'].forEach((id) => {
      assert.ok(view.steps.find((s) => s.id === byId(view, id).step).hidden, id);
    });
    assert.deepStrictEqual(byId(view, 'cheapPrice').showIf, { id: 'cheapCharge', value: 'fixed' });
    await assert.rejects(handlers.setup_set(values(view, { floorSoc: '40', reserveSoc: '30' })), /error_setup_soc_order/);
    await assert.rejects(handlers.setup_set(values(view, { maxSoc: '25' })), /error_setup_soc_order/);
    const { device } = await handlers.setup_set(values(view, { floorSoc: '10', reserveSoc: '30', maxSoc: '90' }));
    assert.strictEqual(device.settings.maxSoc, 90);
  });

  await test('gas: pairing asks only the price, the preset budget is on', async () => {
    const { view, handlers } = await pairView(await fakeDriver(GasDriver), { source_device_type: 'Homey device' });
    assert.deepStrictEqual(view.steps.filter((s) => !s.hidden && !s.roles).map((s) => s.id), ['price']);
    assert.ok(!view.settings.some((s) => s.id === 'show_year'));
    const { device } = await handlers.setup_set(values(view));
    assert.strictEqual(String(device.settings.budget), '1100');
  });

  await test('gas: contract start repair only, 1 January by default, checked', async () => {
    const { view, handlers } = await pairView(await fakeDriver(GasDriver), { source_device_type: 'Homey device' });
    const start = byId(view, 'start_date');
    assert.deepStrictEqual([start.type, start.value, Array.isArray(start.months)], ['daymonth', '0101', true]);
    assert.ok(view.steps.find((s) => s.id === start.step).hidden);
    await assert.rejects(handlers.setup_set(values(view, { start_date: '3213' })), /error_start_date/);
    const { device } = await handlers.setup_set(values(view, { start_date: '0107', show_year: false }));
    assert.strictEqual(device.settings.start_date, '0107');
    assert.ok(device.capabilities.includes('meter_m3_this_contract'));
    const plain = await handlers.setup_set(values(view, { show_year: false }));
    assert.ok(!plain.device.capabilities.some((cap) => cap.includes('_contract')));
  });

  await test('heat: fixed tariff per kWh, unit from the source, preset budget in kWh', async () => {
    const driver = await fakeDriver(HeatDriver);
    driver._setupSourceDevice = async () => ({
      id: 'src', capabilities: ['meter_heat', 'meter_water'], capabilitiesObj: { meter_heat: { type: 'number', units: 'GJ' }, meter_water: { type: 'number', units: 'm³' } },
    });
    const { view, handlers } = await pairView(driver, { source_device_type: 'Homey device', tariff_update_group: 1 });
    assert.ok(!byId(view, 'tariff_update_group'));
    assert.deepStrictEqual([byId(view, 'tariff').showIf, byId(view, 'tariff').info], [undefined, 'repair.setup_heat_tariff_info']);
    assert.strictEqual(byId(view, 'source_unit').value, 'GJ');
    const { device } = await handlers.setup_set(values(view, { tariff: '0.17' }));
    assert.deepStrictEqual([device.settings.tariff_update_group, device.settings.tariff, device.settings.source_unit, device.settings.budget],
      [0, 0.17, 'GJ', '10000']);
    assert.ok(device.settings.currency);
    assert.ok(device.capabilities.includes('meter_heat') && device.capabilities.includes('meter_kwh_this_contract') === false);
  });

  await test('heat: sources with GJ/MWh or a heat meter listed, kWh only with a heat hint, to map by hand', async () => {
    const driver = await fakeDriver(HeatDriver);
    const dev = (caps) => ({ capabilities: Object.keys(caps), capabilitiesObj: Object.fromEntries(Object.entries(caps).map(([id, units]) => [id, { type: 'number', units }])) });
    assert.deepStrictEqual(driver.checkDeviceCompatibility(dev({ meter_heat: 'MWh' })), { found: true, useMeasureSource: false });
    assert.ok(!driver.checkDeviceCompatibility(dev({ meter_power: 'kWh' })).found);
    assert.ok(driver.checkDeviceCompatibility(dev({ fjernvarme_kwh_day: 'kWh' })).needsMapping);
    assert.ok(!driver.checkDeviceCompatibility(dev({ meter_gas: 'm³' })).found);
    assert.strictEqual(driver.autoSourceCapGroup(dev({ measure_temperature: '°C', 'meter_energy.heat': 'GJ' })).p1, 'meter_energy.heat');
    assert.strictEqual(driver.autoSourceCapGroup(dev({ meter_power: 'kWh' })), null);
  });

  await test('heat: readings from the source in kWh, flow values too, own value not again', async () => {
    const seen = [];
    const { updateMeter } = SumDevice.prototype;
    SumDevice.prototype.updateMeter = async (v) => seen.push(v);
    const device = Object.create(HeatDevice.prototype);
    device.driver = { constructor: HeatDriver };
    device.getSettings = () => ({ source_unit: 'GJ' });
    await device.updateMeter(1.8);
    await device.updateMeter(500, { selfPoll: true });
    device.getSettings = () => ({ source_unit: 'MWh' });
    await device.updateMeter(2);
    device.getSettings = () => ({});
    await device.updateMeter(7);
    SumDevice.prototype.updateMeter = updateMeter;
    assert.deepStrictEqual(seen.map((v) => Math.round(v * 1000) / 1000), [500, 500, 2000, 7]);
  });

  await test('heat: tariff per meter unit, money per kWh, price info in the meter unit', async () => {
    const device = Object.create(HeatDevice.prototype);
    device.driver = { constructor: HeatDriver };
    device.settings = { source_unit: 'GJ', tariff: 50 };
    device.getSettings = () => device.settings;
    assert.strictEqual(Math.round(device.fixedTariff() * 1e4) / 1e4, 0.18);
    assert.strictEqual(device.tariffUnit(), 'GJ');
    device.settings = { tariff: 0.2 };
    assert.deepStrictEqual([device.fixedTariff(), device.tariffUnit()], [0.2, 'kWh']);
  });

  await test('heat: history from the source growth scaled to kWh', async () => {
    const { sourceMeterAt } = SumDevice.prototype;
    SumDevice.prototype.sourceMeterAt = async () => async () => 9;
    const device = Object.create(HeatDevice.prototype);
    device.ds = { cmap: { meter_source: 'meter_heat' } };
    device.driver = { constructor: HeatDriver };
    device.getSettings = () => ({ source_unit: 'MWh' });
    device.getCapabilityValue = () => 10;
    const at = await device.sourceMeterAt();
    SumDevice.prototype.sourceMeterAt = sourceMeterAt;
    assert.strictEqual(await at(0), -990);
  });

  await test('heat: water volume role from the source, price per m³ only in repair, no volume role without m³', async () => {
    const driver = await fakeDriver(HeatDriver);
    delete driver.setupRoles;
    driver._setupSourceDevice = async () => ({
      id: 'src', name: 'Src', capabilities: ['meter_heat', 'meter_water'], capabilitiesObj: { meter_heat: { type: 'number', units: 'GJ' }, meter_water: { type: 'number', units: 'm³' } },
    });
    const { view } = await pairView(driver, { source_device_type: 'Homey device' });
    assert.ok(view.roles.items.some((item) => item.key === 'vol' && item.auto));
    assert.ok(!byId(view, 'tariff_volume') || view.steps.find((st) => st.id === byId(view, 'tariff_volume').step).hidden);
    driver._setupSourceDevice = async () => ({
      id: 'src', name: 'Src', capabilities: ['meter_heat'], capabilitiesObj: { meter_heat: { type: 'number', units: 'GJ' } },
    });
    const plain = await pairView(driver, { source_device_type: 'Homey device' });
    assert.ok(!plain.view.roles.items.some((item) => item.key === 'vol'));
    const src = { capabilities: ['meter_heat', 'meter_water'] };
    assert.strictEqual(driver.sourceCapGroupFor({ ...src, capabilitiesObj: { meter_water: { type: 'number', units: 'm³' } }, capabilities: ['meter_water'] }, null), null);
  });

  await test('heat: water volume booked at the price per m³ with the energy money, new source or lower value not', async () => {
    const store = {};
    const caps = {};
    const device = Object.create(HeatDevice.prototype);
    Object.assign(device, {
      migrated: true,
      meterMoney: {
        hour: 1, day: 1, month: 1, year: 1,
      },
      getSettings: () => ({ tariff_volume: 2 }),
      getStoreValue: (k) => store[k],
      setStoreValue: async (k, v) => {
        store[k] = v;
      },
      hasCapability: (c) => c in caps,
      addCapability: async (c) => {
        caps[c] = null;
      },
      getCapabilityValue: (c) => caps[c],
      setCapability: async (c, v) => {
        caps[c] = v;
      },
      error: (e) => {
        throw e;
      },
    });
    const { updateMoney } = SumDevice.prototype;
    SumDevice.prototype.updateMoney = async function update() {
      caps.meter_money_this_day = this.meterMoney.day;
    };
    await device.updateVolume(10, 'flow');
    await device.updateMoney();
    await device.updateVolume(10.5, 'flow');
    await device.updateMoney();
    await device.updateVolume(3, 'meter_water');
    await device.updateMoney();
    await device.updateVolume(2, 'meter_water');
    await device.updateMoney();
    SumDevice.prototype.updateMoney = updateMoney;
    assert.deepStrictEqual([caps.meter_heat_volume, caps.meter_money_this_day, store.volumeOn], [2, 2, true]);
    assert.ok(device.wantedCapabilities.toString().includes('volumeOn'));
  });

  await test('heat: volume used before midnight counts in the day that ended', async () => {
    const store = { volumeBase: { value: 10, from: 'flow' } };
    const device = Object.create(HeatDevice.prototype);
    Object.assign(device, {
      meterMoney: { day: 1 }, volumeNow: { value: 11, from: 'flow' }, getSettings: () => ({ tariff_volume: 2 }), getStoreValue: (k) => store[k], setStoreValue: async () => {}, error: () => {},
    });
    const { updateMoney } = SumDevice.prototype;
    let ended;
    SumDevice.prototype.updateMoney = async function roll() {
      ended = this.meterMoney.day;
      this.meterMoney = { day: 0 };
    };
    await device.updateMoney();
    SumDevice.prototype.updateMoney = updateMoney;
    assert.deepStrictEqual([ended, device.meterMoney.day], [3, 0]);
  });

  await test('heat: the same volume capability on another source is a new base', async () => {
    const seen = [];
    const { updateGroupMeter } = SumDevice.prototype;
    SumDevice.prototype.updateGroupMeter = async () => {};
    const device = Object.create(HeatDevice.prototype);
    Object.assign(device, {
      lastGroupMeterReady: true, sourceCapGroup: { vol: 'meter_water' }, lastGroupMeter: { vol: 5 }, updateVolume: async (v, from) => seen.push(from),
    });
    for (const id of ['a', 'b']) {
      device.getSettings = () => ({ homey_device_id: id });
      await device.updateGroupMeter();
    }
    SumDevice.prototype.updateGroupMeter = updateGroupMeter;
    assert.notStrictEqual(seen[0], seen[1]);
  });

  await test('heat: a normal step after quiet days is not a meter jump, a big one is', async () => {
    const device = Object.create(HeatDevice.prototype);
    Object.assign(device, {
      ds: { cmap: { meter_source: 'm', last_hour: 'h', last_day: 'd' } }, getCapabilityValue: (c) => (c === 'm' ? 1000 : 0), getName: () => 'heat', log: () => {},
    });
    await device.checkMeterJump(1002.8);
    await device.checkMeterJump(1150);
    await assert.rejects(device.checkMeterJump(3000), /anomalous/);
  });

  await test('heat: daily reset seen in the unit of the source', async () => {
    const device = Object.create(HeatDevice.prototype);
    device.driver = { constructor: HeatDriver };
    const seen = [];
    Object.assign(device, {
      migrated: true,
      settings: { homey_device_daily_reset: true },
      getSettings: () => ({ source_unit: 'GJ', homey_device_daily_reset: true }),
      dayStartCumVal: 1000,
      cumVal: 1000,
      lastAbsVal: 0,
      log: () => {},
      checkMeterJump: async (v) => {
        seen.push(Math.round(v * 100) / 100);
        throw Error('stop');
      },
      error: () => {},
    });
    await device.updateMeter(0.36);
    await device.updateMeter(0.0018);
    await device.updateMeter(0.036);
    assert.deepStrictEqual(seen, [1100, 1100.5, 1110]);
  });

  await test('heat: volume role skips a gas meter', async () => {
    const driver = await fakeDriver(HeatDriver);
    const src = { capabilitiesObj: { meter_heat: { type: 'number', units: 'GJ' }, meter_gas: { type: 'number', units: 'm³' }, meter_water: { type: 'number', units: 'm³' } } };
    assert.strictEqual(driver.autoSourceCapGroup(src).vol, 'meter_water');
    delete src.capabilitiesObj.meter_water;
    assert.strictEqual(driver.autoSourceCapGroup(src).vol, null);
  });

  await test('heat repair: another source brings its unit, the tariff and a planned tariff follow', async () => {
    const driver = await fakeDriver(HeatDriver);
    const source = (id, units) => ({
      id, name: id, capabilities: ['meter_heat'], capabilitiesObj: { meter_heat: { type: 'number', units } },
    });
    const sources = { a: source('a', 'GJ'), b: source('b', 'kWh'), c: source('c', 'MWh') };
    driver._setupSourceDevice = async (s) => sources[s.homey_device_id];
    const own = {
      source_device_type: 'Homey device', homey_device_id: 'a', source_unit: 'GJ', tariff: 50,
    };
    const self = { getSettings: () => own, getStoreValue: () => null };
    const parse = (id, unit = 'GJ', tariff = 50) => PairSetup.parseSetup(driver, { settings: { ...own, homey_device_id: id } }, { ...own, homey_device_id: id }, { settings: { source_unit: unit, tariff } }, true, { budget: false, self });
    const kwh = await parse('b');
    assert.deepStrictEqual([kwh.source_unit, kwh.tariff], ['kWh', 0.18]);
    const mwh = await parse('c');
    assert.deepStrictEqual([mwh.source_unit, mwh.tariff], ['MWh', 180]);
    const same = await parse('a', 'MWh', 60);
    assert.deepStrictEqual([same.source_unit, same.tariff], ['MWh', 60], 'same source: the user chooses');

    const store = { pendingSetup: { from: '2027-01-01', settings: { tariff: 60 } } };
    const device = Object.create(HeatDevice.prototype);
    Object.assign(device, {
      driver: { constructor: HeatDriver },
      getStoreValue: (k) => store[k],
      setStoreValue: async (k, v) => {
        store[k] = v;
      },
    });
    await device.convertPlannedTariff(own, { ...own, source_unit: 'MWh', tariff: 55 });
    assert.strictEqual(store.pendingSetup.settings.tariff, 60, 'own new tariff: plan kept');
    await device.convertPlannedTariff(own, { ...own, ...kwh });
    assert.strictEqual(store.pendingSetup.settings.tariff, 0.216);
  });

  await test('grid: room below max. export grows with import, so batteries may discharge into the home', async () => {
    const room = (gridW, settings = { exportLimit: true, maxExportW: 0 }) => {
      const device = Object.create(GridDevice.prototype);
      Object.assign(device, { getSettings: () => settings, getCapabilityValue: () => gridW });
      return device.getExportCapRoomW();
    };
    assert.deepStrictEqual([room(2000), room(0), room(-300), room(null), room(2000, {})], [2000, 0, -300, 0, null]);
    const decide = (roomW) => BatteryControl.decide({
      mode: 'xom', slot: null, now: Date.now(), gridW: 2000, batteryW: 0, socPct: 60, capacityKwh: 10, maxChargeW: 3000, maxDischargeW: 3000, minSocPct: 0, minW: 0 - roomW, state: {}, xomStepW: -2000, xomNeedW: -2000,
    });
    assert.ok(decide(room(2000)).powerW < 0);
  });

  await test('grid: pairing in the Netherlands asks only the price', async () => {
    const { view, handlers } = await pairView(await fakeDriver(GridDriver), { source_device_type: 'Homey device' });
    assert.deepStrictEqual(view.steps.filter((s) => !s.hidden && !s.roles).map((s) => s.id), ['price']);
    ['markup_month', 'start_date', 'connectionAmps', 'peakPreset'].forEach((id) => {
      assert.ok(view.steps.find((s) => s.id === byId(view, id).step).hidden, id);
    });
    const { device } = await handlers.setup_set(values(view));
    assert.strictEqual(device.settings.peakPreset, 'none');
  });

  await test('power: pairing asks appliance, ready-by times and price on two screens, plan hours repair only', async () => {
    const { view } = await pairView(await fakeDriver(PowerDriver), { source_device_type: 'Homey device' });
    assert.deepStrictEqual(view.steps.filter((s) => !s.hidden && !s.roles).map((s) => s.id), ['appliance', 'price']);
    assert.strictEqual(byId(view, 'appliance_ready_by').step, 'appliance');
    assert.ok(view.steps.find((s) => s.id === byId(view, 'appliance_plan_hours').step).hidden, 'plan hours repair only');
    assert.deepStrictEqual(byId(view, 'appliance_ready_by').showIf, { id: 'appliance_mode', values: ['forecast', 'plan'] });
    assert.deepStrictEqual(byId(view, 'appliance_plan_hours').showIf, { id: 'appliance_ready_by', not: '' }, 'hours only with a time');
    assert.ok(byId(view, 'appliance_ready_by').empty);
    assert.strictEqual(byId(view, 'appliance_ready_by').value, '');
    assert.strictEqual(byId(view, 'appliance_plan_hours').value, 12);
  });

  await test('power: ready-by times and plan hours are saved at pairing', async () => {
    const { view, handlers } = await pairView(await fakeDriver(PowerDriver), { source_device_type: 'Homey device' });
    const { device } = await handlers.setup_set(values(view, { appliance_mode: 'forecast', appliance_ready_by: '19:00 7:00', appliance_plan_hours: '10' }));
    assert.strictEqual(device.settings.appliance_ready_by, '07:00, 19:00');
    assert.strictEqual(Number(device.settings.appliance_plan_hours), 10);
    assert.ok(!byId(view, 'climate'));
    assert.deepStrictEqual(byId(view, 'appliance_mode').options.map((o) => o.id), ['off', 'forecast', 'climate']);
    assert.ok(view.steps.find((s) => s.id === byId(view, 'markup_month').step).hidden);
  });

  await test('power: heating or cooling is the climate setting, ready-by times checked', async () => {
    const driver = await fakeDriver(PowerDriver);
    const parsed = { appliance_mode: 'climate', appliance_ready_by: '18:00 7:00' };
    driver.setupParsed(parsed);
    assert.strictEqual(parsed.climate, true);
    assert.strictEqual(parsed.appliance_ready_by, '07:00, 18:00');
    const plan = { appliance_mode: 'plan' };
    driver.setupParsed(plan);
    assert.strictEqual(plan.climate, false);
    assert.throws(() => driver.setupParsed({ appliance_ready_by: '25:00' }));
    assert.strictEqual(PowerDriver.setupMode({ source_device_type: 'Homey device', appliance_mode: 'off', climate: true }), 'climate');
    assert.strictEqual(PowerDriver.setupMode({ source_device_type: 'Homey device', appliance_mode: 'plan', climate: false }), 'forecast');
    assert.strictEqual(PowerDriver.applianceMode({ source_device_type: 'Homey device', appliance_mode: 'climate' }), 'off');
  });

  await test('power repair: an appliance is not counted by itself', async () => {
    const driver = await fakeDriver(PowerDriver);
    const own = {
      source_device_type: 'Homey device', homey_device_id: 'plug', appliance_mode: 'plan', tariff_update_group: 1,
    };
    const device = {
      getName: () => 'Washer',
      getSettings: () => own,
      getStoreValue: () => null,
      setStoreValue: async () => {},
      onSettings: async () => {},
      setSettings: async (set) => {
        Object.assign(own, set);
      },
      restartDevice: async () => {},
    };
    const power = { getDevices: () => [device], constructor: { applianceMode: PowerDriver.applianceMode } };
    const { getDriver } = driver.homey.drivers;
    driver.homey.drivers.getDriver = (id) => (id === 'power' ? power : getDriver(id));
    const s = session();
    PairSetup.registerRepair(driver, s, device, async () => [], []);
    const view = await s.handlers.setup_get();
    const result = await s.handlers.setup_set(values(view));
    assert.strictEqual(result.next, 'repair_start');
    assert.strictEqual(s.handlers.showView, undefined);
  });

  await test('repair: the same source keeps Watt and daily reset as they are, another source starts fresh', async () => {
    const driver = await fakeDriver(PowerDriver);
    const sources = {
      plug: { id: 'plug', name: 'Plug', capabilities: ['measure_power', 'meter_power'] },
      other: { id: 'other', name: 'Other', capabilities: ['measure_power', 'meter_power'] },
    };
    driver._setupSourceDevice = async (settings) => sources[settings.homey_device_id];
    for (const [watt, reset] of [[true, false], [false, true], [false, false]]) {
      const own = {
        source_device_type: 'Homey device', homey_device_id: 'plug', use_measure_source: watt, homey_device_daily_reset: reset, tariff_update_group: 1,
      };
      const device = { getName: () => 'Hairdryer', getSettings: () => own, getStoreValue: () => null };
      const viewOf = async (id) => {
        const s = session();
        PairSetup.registerRepair(driver, s, device, async () => [], driver.sourceSettingIds());
        s.handlers.list_devices_selection([{ name: sources[id].name, settings: driver.getDeviceSettings(sources[id]) }]);
        return s.handlers.setup_get();
      };
      const same = await viewOf('plug');
      assert.deepStrictEqual([byId(same, 'use_measure_source').value, byId(same, 'homey_device_daily_reset').value], [watt, reset]);
      assert.strictEqual((await viewOf('other')).settings.find((x) => x.id === 'use_measure_source').value, false);
    }
  });

  await test('second repair in one session: the values saved in the first', async () => {
    const driver = await fakeDriver(PowerDriver);
    delete driver.setupRoles;
    const source = { id: 'plug', name: 'Plug', capabilities: ['measure_power', 'meter_power'] };
    driver._setupSourceDevice = async () => source;
    let own = { source_device_type: 'Homey device', homey_device_id: 'plug', use_measure_source: true };
    const device = { getName: () => 'Hairdryer', getSettings: () => ({ ...own }), getStoreValue: () => null };
    const s = session();
    PairSetup.registerRepair(driver, s, device, async () => [], driver.sourceSettingIds());
    own = { ...own, use_measure_source: false };
    s.handlers.list_devices_selection([{ name: 'Plug', settings: driver.getDeviceSettings(source) }]);
    assert.strictEqual(byId(await s.handlers.setup_get(), 'use_measure_source').value, false);
  });

  await test('repair shows the meter chosen by hand', async () => {
    const driver = await fakeDriver(PowerDriver);
    delete driver.setupRoles;
    const source = {
      id: 'src', name: 'CT', capabilities: ['measure_power', 'meter_power', 'meter_power.imported'], capabilitiesObj: {},
    };
    ['meter_power', 'meter_power.imported'].forEach((id) => Object.assign(source.capabilitiesObj, { [id]: { id, title: id, units: 'kWh' } }));
    driver._setupSourceDevice = async () => source;
    const own = { source_device_type: 'Homey device', homey_device_id: 'src', use_measure_source: false };
    const stored = { sourceId: 'src', caps: { p1: 'meter_power.imported' } };
    const device = { getName: () => 'WTW', getSettings: () => own, getStoreValue: (key) => (key === 'sourceCaps' ? stored : null) };
    const s = session();
    PairSetup.registerRepair(driver, s, device, async () => [], driver.sourceSettingIds());
    s.handlers.list_devices_selection([{ name: 'CT', settings: driver.getDeviceSettings(source) }]);
    const view = await s.handlers.setup_get();
    assert.strictEqual(view.roles.items.find((item) => item.key === 'p1').selected, 'meter_power.imported');
  });

  await test('repair shows the present value of every setting, from every choice, for every driver', async () => {
    const names = ['appliance', 'battery', 'evCharger', 'gas', 'grid', 'heat', 'power', 'solar', 'water'];
    const other = (def) => {
      if (def.type === 'checkbox') return !def.value;
      if (def.type === 'number') return (Number(def.value) || 0) + (def.max !== undefined && (Number(def.value) || 0) + 1 > def.max ? -1 : 1);
      if (def.type === 'dropdown') return ((def.values || []).find((v) => v.id !== def.value) || {}).id;
      return 'text';
    };
    const wrong = [];
    let checked = 0;
    for (const name of names) {
      // eslint-disable-next-line global-require
      const driver = await fakeDriver(require(`../../drivers/${name}/driver`));
      const defs = PairSetup.settingDefs(driver);
      const own = {};
      Object.entries(defs).forEach(([id, def]) => {
        const value = other(def);
        if (value !== undefined) own[id] = value;
      });
      Object.assign(own, { source_device_type: 'Homey device', homey_device_id: 'src', homey_device_name: 'Src' }, { tariff_update_group: 1, start_date: '0301' }, own.distribution ? { distribution: 'NL_AVG', budget: '1234' } : {});
      const device = { getName: () => name, getSettings: () => own, getStoreValue: () => null };
      const listed = driver.getDeviceSettings ? driver.getDeviceSettings({ id: 'src', name: 'Src', capabilities: [] }) : { homey_device_id: 'src' };
      for (const from of ['settings', 'list']) {
        const s = session();
        PairSetup.registerRepair(driver, s, device, async () => [], driver.sourceSettingIds());
        if (from === 'list') s.handlers.list_devices_selection([{ name: 'Src', settings: { ...listed } }]);
        const view = await s.handlers.setup_get();
        const shown = view.settings.filter((x) => defs[x.id] && own[x.id] !== undefined);
        checked += shown.length;
        wrong.push(...shown.filter((x) => String(x.value) !== String(own[x.id]))
          .map((x) => `${name}.${x.id} (${from}): ${x.value} instead of ${own[x.id]}`));
      }
    }
    assert.ok(checked > 100, `only ${checked} checked`);
    assert.deepStrictEqual(wrong, []);
  });

  await test('pairing with found meters: daily reset still asked, grid needs export found too', async () => {
    const driver = await fakeDriver(SolarDriver);
    driver.setupRoles = async () => ({
      deviceId: 'src', items: [], pairHidden: true, pairKeep: ['homey_device_daily_reset'],
    });
    const { view } = await pairView(driver, { source_device_type: 'Homey device' });
    const step = view.steps.find((st) => st.id === byId(view, 'homey_device_daily_reset').step);
    assert.ok(!step.hidden && !step.roles, step.id);
    const grid = await fakeDriver(GridDriver);
    delete grid.setupRoles;
    const caps = (list) => ({
      id: 'src', name: 'P1', capabilities: list, capabilitiesObj: {},
    });
    grid._setupSourceDevice = async () => caps(['meter_power.imported', 'measure_power']);
    grid.autoSourceCapGroup = () => ({ p1: 'meter_power.imported', n1: null });
    const dev = { settings: { source_device_type: 'Homey device', homey_device_id: 'src' } };
    assert.strictEqual((await grid.setupRoles(dev, {})).pairHidden, false);
    grid.autoSourceCapGroup = () => ({ p1: 'meter_power.imported', n1: 'meter_power.exported' });
    grid._setupSourceDevice = async () => caps(['meter_power.imported', 'meter_power.exported', 'measure_power']);
    assert.strictEqual((await grid.setupRoles(dev, {})).pairHidden, true);
  });

  await test('solar: location in the advanced step', async () => {
    const { view } = await pairView(await fakeDriver(SolarDriver), { source_device_type: 'Homey device' });
    assert.strictEqual(byId(view, 'lat').step, 'advanced');
    assert.strictEqual(view.steps.find((s) => s.id === 'year').hidden, true);
    assert.ok(!view.settings.some((s) => s.id === 'show_year'));
    assert.strictEqual(byId(view, 'peakPower').value, 0);
  });

  await test('price: advanced fields with their defaults and hints, a bad formula refused', async () => {
    const driver = Object.create(PriceDriver.prototype);
    Object.assign(driver, {
      homey: {
        __: (key) => key,
        i18n: { getLanguage: () => 'en' },
        clock: { getTimezone: () => 'Europe/Amsterdam' },
        geolocation: { getLatitude: () => 52.37, getLongitude: () => 4.9 },
        drivers: { getDriver: () => ({ getDevices: () => [] }) },
        app: { manifest },
      },
      log: () => {},
      error: () => {},
      ds: { driverId: 'price' },
    });
    const s = session();
    PriceSetup.registerPair(driver, s);
    const data = await s.handlers.setup_get();
    assert.deepStrictEqual(data.advanced, ['priceProvider', 'entsoeApiKey', 'forecastProvider', 'energyForecastApiKey', 'variableMarkupAbsPrice',
      'export_variableMarkupAbsPrice', 'formula', 'export_formula', 'decimals', 'priceLevelHours']);
    assert.strictEqual(data.defs.decimals.value, 4);
    assert.strictEqual(data.defs.priceLevelHours.value, 4);
    assert.strictEqual(data.defs.priceProvider.value, 'AUTO');
    assert.ok(data.defs.fixedMarkup.hint.startsWith('Per kWh'));
    assert.ok(data.defs.exchangeRate && data.defs.export_show_chart_line);
    const form = {
      ...data.values, biddingZone: data.values.powerZone, decimals: '3', exchangeRate: '11.5', priceProvider: 'ENTSOE',
    };
    const { device } = await s.handlers.setup_set(form);
    assert.strictEqual(device.settings.decimals, 3);
    assert.strictEqual(device.settings.exchangeRate, 11.5);
    assert.strictEqual(device.settings.priceProvider, 'ENTSOE');
    await assert.rejects(s.handlers.setup_set({ ...form, formula: 'market +* 2' }), /error_formula_/);
    assert.strictEqual(data.defs.weekendOn.value, false);
    const weekend = await s.handlers.setup_set({
      ...form, weekendOn: true, fixedMarkupWeekend: '0', export_weekendOn: false,
    });
    assert.strictEqual(weekend.device.settings.weekendOn, true);
    assert.strictEqual(weekend.device.settings.fixedMarkupWeekend, 0);
    assert.strictEqual(weekend.device.settings.export_weekendOn, false);
  });

  await test('price: fixed import with market export, through the real form logic and back', async () => {
    const driver = Object.create(PriceDriver.prototype);
    Object.assign(driver, {
      homey: {
        __: (key) => key,
        i18n: { getLanguage: () => 'en' },
        clock: { getTimezone: () => 'Europe/Stockholm' },
        geolocation: { getLatitude: () => 59.3, getLongitude: () => 18 },
        drivers: { getDriver: () => ({ getDevices: () => [] }) },
        app: { manifest },
      },
      log: () => {},
      error: () => {},
      ds: { driverId: 'price' },
    });
    const s = session();
    PriceSetup.registerPair(driver, s);
    const data = await s.handlers.setup_get();
    const views = ['pair', 'repair'].map((v) => fs.readFileSync(path.join(__dirname, `../../drivers/price/${v}/setup.html`), 'utf8'));
    const formOf = (html, values, radios = { commodity: 'power', tariffType: 'dynamic' }) => {
      const part = (from, to) => html.slice(html.indexOf(from), html.indexOf(to, html.indexOf(from)));
      const code = [part('const commodity = ', 'const hasFloor = '), part('const QUESTIONS = [', 'const wasOn = '),
        part('const SAME = [', 'let exportModeTouched'), part('const collect = ', 'const dayNightDefault')].join('\n');
      const fields = Object.fromEntries(Object.entries(values).map(([id, v]) => [id, { value: v, checked: v === true, tagName: 'INPUT' }]));
      const make = new Function('data', 'radio', 'input', 'matchingDaps', `${code}; return { collect, startImportMode, qShown, isSet, pct: QUESTIONS[0] };`); // eslint-disable-line no-new-func
      return make({ ...data, values }, (name) => radios[name], (id) => fields[id] || null, () => []);
    };
    const prices = (settings) => PriceFormula.applyPrices([50, -10, 200].map((price, i) => ({ time: new Date(Date.UTC(2027, 0, 4, i)), price })), settings, 'UTC');
    for (const html of views) {
      const values = {
        ...data.values, biddingZone: data.values.powerZone, vat: 25, fixedMarkup: 0.2, export_fixedMarkup: 0.05, marketFloor: true, variableMarkupAbsPrice: 3, exportMode: 'market', importMode: 'fixed',
      };
      const form = formOf(html, values);
      assert.strictEqual(form.qShown(form.pct, ''), false, 'no % on the market price for a fixed import');
      assert.strictEqual(form.qShown(form.pct, 'export_'), true);
      const { settings } = (await s.handlers.setup_set(form.collect())).device;
      assert.strictEqual(settings.tariffType, 'dynamic');
      assert.strictEqual(settings.biddingZone, data.values.powerZone);
      assert.strictEqual(settings.formulaInUse, '0.2 * 1.25');
      const out = prices(settings);
      assert.deepStrictEqual(out.map((x) => x.importPrice), [0.25, 0.25, 0.25]);
      out.forEach((x, i) => assert.ok(Math.abs(x.exportPrice - ([0.05, -0.01, 0.2][i] + 0.05)) < 1e-6, `export follows the market: ${x.exportPrice}`));

      const stored = { ...values, ...settings };
      const again = formOf(html, { ...stored, importMode: form.startImportMode(stored) });
      assert.strictEqual(again.startImportMode(stored), 'fixed', 'repair opens as fixed');
      assert.strictEqual(again.isSet('variableMarkup'), false, 'not shown as -100 %');
      assert.strictEqual((await s.handlers.setup_set(again.collect())).device.settings.formulaInUse, '0.2 * 1.25', 'saving again changes nothing');

      const back = (await s.handlers.setup_set(formOf(html, { ...stored, importMode: 'market' }).collect())).device.settings;
      assert.strictEqual(back.variableMarkup, 0);
      assert.strictEqual(back.formulaInUse, '(market + 0.2) * 1.25', 'back to the market price');

      const same = (await s.handlers.setup_set(formOf(html, { ...values, exportMode: 'same' }).collect())).device.settings;
      assert.strictEqual(same.export_formulaInUse, '0.2 * 1.25', 'export same as import is fixed too');
      const gas = formOf(html, { ...values, variableMarkup: 0, biddingZone: data.values.gasZone }, { commodity: 'gas', tariffType: 'dynamic' });
      assert.notStrictEqual(gas.collect().variableMarkup, -100, 'gas keeps the market price');
      assert.strictEqual(form.startImportMode({ variableMarkup: -100, variableMarkupAbsPrice: 5 }), 'market', 'another formula is kept');
      assert.strictEqual(form.startImportMode({ variableMarkup: -100, tariffType: 'fixed' }), 'market');
    }
  });

  await test('battery repair: device values only when the source changes, control needs a setpoint', async () => {
    const driver = await batteryDriver();
    driver.setupRoles = async () => ({ deviceId: 'src', items: [{ key: 'setpoint', auto: 'target_power', options: [] }] });
    const device = {
      getName: () => 'Bat', getSettings: () => ({ tariff_update_group: 1, homey_device_id: 'src', batCapacity: 5.05 }), getStoreValue: () => null,
    };
    const repair = () => {
      const s = session();
      PairSetup.registerRepair(driver, s, device, async () => [], []);
      return s.handlers;
    };
    // Settings only (no list): the device values step stays hidden, Previous goes to the choices.
    let h = repair();
    let view = await h.setup_get();
    assert.strictEqual(view.steps[0].id, 'device');
    assert.strictEqual(view.steps[0].hidden, true);
    assert.strictEqual(view.back, 'repair_start');
    assert.deepStrictEqual(byId(view, 'batteryControl').showIf, { role: 'setpoint' });
    assert.strictEqual(byId(view, 'learnReset').step, 'battery');
    // Another source from the list: the device values first.
    h = repair();
    h.list_devices_selection([{ name: 'Src', settings: { tariff_update_group: 1, homey_device_id: 'src' } }]);
    view = await h.setup_get();
    assert.strictEqual(view.steps[0].hidden, undefined);
    assert.strictEqual(view.back, 'list_devices');
    // Only the device values: the settings stay as they are, hidden in the view.
    assert.ok(view.steps.filter((st) => !st.hidden).every((st) => st.roles), 'only the roles steps');
    assert.strictEqual(view.steps.find((st) => st.id === 'battery').hidden, true);
    assert.strictEqual(byId(view, 'batCapacity').value, 5.05);
  });

  console.log(failed ? `\n${failed} failed` : '\nall passed');
  // The drivers' polling helpers keep a retry timer: do not wait for it.
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
