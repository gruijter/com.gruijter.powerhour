/* eslint-disable global-require, import/no-dynamic-require, max-len */

'use strict';

const DEVICES = require('./devices');

const SOURCE = {
  grid: 'P1 meter', power: 'Washing machine plug', gas: 'Gas meter', water: 'Water meter', heat: 'Heat meter', solar: 'Inverter', battery: 'Home battery', evCharger: 'Wallbox (Kia)', appliance: 'Dishwasher',
};

const priceDevice = (commodity, group, name) => ({
  getName: () => name,
  getSettings: () => ({ commodity, tariff_update_group: group }),
  getStoreValue: () => null,
});

module.exports = async (ROOT, {
  lang, mode, preset, driverId, tr, locale, manifest,
}) => {
  const base = ['generic_sum_driver', 'generic_bat_driver'].map((f) => require(`${ROOT}/lib/genericDeviceDrivers/${f}`));
  base.forEach((B) => {
    Object.getPrototypeOf(B.prototype).onInit = async () => {};
  });
  const Driver = require(`${ROOT}/drivers/${driverId}/driver`);
  const driver = Object.create(Driver.prototype);
  const defaultPrices = [priceDevice('power', 1, 'Price NL'), priceDevice('gas', 1, 'Gas price NL'), priceDevice('water', 1, 'Water price')];
  const prices = preset.noPrice ? [] : (preset.prices || []).map((p) => priceDevice(p.commodity || 'power', p.group, p.name)).concat(preset.prices ? [] : defaultPrices);
  const own = (preset.others || []).map((name, i) => ({ getName: () => name, getSettings: () => ({ homey_device_id: `other${i}`, tariff_update_group: 1 }) }));
  const others = { evCharger: preset.evChargers ? [{ getName: () => 'Wallbox', getSettings: () => ({ tariff_update_group: 1 }), getCapabilityValue: () => null }] : [], [driverId]: own, price: prices };
  const api = {
    devices: {
      getDevices: async () => Object.fromEntries(Object.values(DEVICES).map((d) => [d.id, d])),
      getDevice: async ({ id }) => Object.values(DEVICES).find((d) => d.id === id) || null,
    },
    insights: { getLogs: async () => [], getLogEntries: async () => ({ values: [] }) },
  };
  const timers = {
    setTimeout, clearTimeout, setInterval, clearInterval,
  };
  Object.assign(driver, {
    homey: {
      __: (key, vars) => {
        let t = tr(locale, key);
        Object.entries(vars || {}).forEach(([k, v]) => {
          t = t.split(`__${k}__`).join(v);
        });
        return t;
      },
      i18n: { getLanguage: () => lang },
      clock: { getTimezone: () => preset.tz || 'Europe/Amsterdam' },
      geolocation: { getLatitude: () => preset.lat ?? 52.37, getLongitude: () => preset.lon ?? 4.9 },
      drivers: { getDriver: (id) => ({ getDevices: () => others[id] || [] }) },
      app: { manifest, api },
      settings: { get: () => null },
      on: () => {},
      ...timers,
    },
    log: () => {},
    error: () => {},
    getDevices: () => own,
    moneyUnits: { 1: { currency: 'EUR', decimals: 2 } },
    pricesNextHours: { 1: Array(24).fill(0.25) },
  });
  await Driver.prototype.onInit.call(driver);
  const handlers = {};
  const s = {
    setHandler: (n, fn) => {
      handlers[n] = fn;
    },
    showView: async () => {},
  };
  const list = () => (driverId === 'battery' || driverId === 'evCharger' ? driver.onPairListDevices() : driver.discoverDevices());
  const pickDev = async () => {
    const devices = await list();
    const want = preset.source || SOURCE[driverId];
    return devices.find((d) => d.name === want) || devices.find((d) => d.name.startsWith(want)) || devices[0];
  };
  let lastSet = null;
  if (mode === 'repair') {
    const dev = await pickDev();
    const defaults = Object.fromEntries(Driver.prototype && (manifest.drivers.find((d) => d.id === driverId).settings || [])
      .flatMap((g) => g.children || [g]).map((x) => [x.id, x.value]));
    let settings = { ...defaults, ...dev.settings, ...(preset.settings || {}) };
    const store = { ...(preset.store || {}) };
    const device = {
      driver,
      homey: driver.homey,
      getName: () => dev.name,
      getSettings: () => settings,
      setSettings: async (st) => {
        settings = { ...settings, ...st };
        lastSet = { ...lastSet, ...st };
      },
      onSettings: async () => {},
      getStoreValue: (k) => store[k],
      setStoreValue: async (k, v) => {
        store[k] = v;
      },
      restartDevice: async () => {},
      onRepairAction: async () => {},
      getCurrencyUnit: () => 'kWh',
    };
    if (preset.fix) {
      device.fixValues = async () => ({ items: [] });
      device.applyFixValues = async () => ({});
    }
    driver.onRepair(s, device);
    if (preset.fromList) await handlers.list_devices_selection([dev]);
    if (preset.only) {
      await handlers.start_get();
      await handlers.start_set({ id: `step_${preset.only}` });
    }
  } else {
    driver.onPair(s);
    await handlers.list_devices_selection([await pickDev()]);
  }
  return { handlers, lastSet: () => lastSet };
};
