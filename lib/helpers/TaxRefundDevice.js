/*
Copyright 2019 - 2026, Robin de Gruijter (gruijter@hotmail.com)

This file is part of com.gruijter.powerhour.

com.gruijter.powerhour is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

com.gruijter.powerhour is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU General Public License for more details.

You should have received a copy of the GNU General Public License
along with com.gruijter.powerhour.  If not, see <http://www.gnu.org/licenses/>.
*/

'use strict';

const DeviceMigrator = require('../DeviceMigrator');
const TaxCorrection = require('./TaxCorrection');
const GridConnection = require('./GridConnection');

const ON_KEY = 'taxRefundOn';
const MONEY_KEY = 'taxRefund';

const isOn = (device) => !!device.getStoreValue(ON_KEY);

const extraCaps = (device) => (isOn(device) ? TaxCorrection.CAPS : []);

const withoutExtras = (caps) => caps.filter((cap) => !TaxCorrection.CAPS.includes(cap));

const configFor = (device) => {
  const map = (device.driver && device.driver.taxRefunds) || {};
  const group = device.getSettings().tariff_update_group;
  return Object.prototype.hasOwnProperty.call(map, group) ? map[group] || null : undefined;
};

const hasCaps = (device) => TaxCorrection.CAPS.every((cap) => device.hasCapability(cap));

const setOn = async (device, on, wanted) => {
  if (isOn(device) === !!on && (device.taxRefundCapsChecked || hasCaps(device) === !!on)) {
    device.taxRefundCapsChecked = true;
    return false;
  }
  device.taxRefundCapsChecked = true;
  const was = isOn(device);
  await device.setStoreValue(ON_KEY, !!on);
  device.log(`tax refund ${on ? 'on' : 'off'}`);
  try {
    await DeviceMigrator.migrateCapabilities(device, wanted());
  } catch (err) {
    await device.setStoreValue(ON_KEY, was).catch(() => null);
    throw err;
  }
  if (on && typeof device.syncMoneyUnits === 'function') await device.syncMoneyUnits();
  return !!on;
};

const showMoney = async (device, money) => {
  if (!isOn(device)) return;
  for (const [cap, value] of Object.entries(TaxCorrection.capValues(money))) {
    if (device.hasCapability(cap)) await device.setCapability(cap, Math.round(value * 10000) / 10000).catch((err) => device.error(err));
  }
};

const addToBattery = async (battery, amount, atMs, nowMs = atMs) => {
  const state = battery.getStoreValue(MONEY_KEY) || {};
  const tz = battery.timeZone || battery.homey.clock.getTimezone();
  const behind = Number.isFinite(state.monthKey) && TaxCorrection.monthKey(atMs, tz) < state.monthKey;
  const booked = TaxCorrection.addMoney(state.money, amount, behind ? nowMs : atMs, tz, state);
  const next = TaxCorrection.addMoney(booked.money, 0, nowMs, tz, booked);
  if (amount) battery.pendingTaxRefund = (battery.pendingTaxRefund || 0) + amount;
  await battery.setStoreValue(MONEY_KEY, next).catch((err) => battery.error(err));
  await showMoney(battery, next.money);
};

const takePending = (device) => {
  const amount = device.pendingTaxRefund || 0;
  device.pendingTaxRefund = 0;
  return amount;
};

const subtractMoney = (meterMoney, amount) => {
  if (!amount) return meterMoney;
  ['hour', 'day', 'month', 'year', 'contract'].forEach((key) => {
    if (typeof meterMoney[key] === 'number') meterMoney[key] -= amount;
  });
  return meterMoney;
};

const batteryDevices = (homey) => {
  try {
    return homey.drivers.getDriver('battery').getDevices();
  } catch {
    return [];
  }
};

const counters = (battery) => ({
  id: battery.getData().id,
  ch: battery.getCapabilityValue('meter_kwh_charging'),
  dis: battery.getCapabilityValue('meter_kwh_discharging'),
});

const tickGrid = async (grid, config, nowMs = Date.now()) => {
  const { importValue, exportValue } = grid.directionalMeter || {};
  if (typeof importValue !== 'number' || typeof exportValue !== 'number') return 0;
  if (!config && !grid.taxCorrection) return 0;
  const bats = batteryDevices(grid.homey).filter((d) => Number.isFinite(d.getCapabilityValue('meter_kwh_charging'))
    && Number.isFinite(d.getCapabilityValue('meter_kwh_discharging')));
  const snap = { imp: importValue, exp: exportValue, bats: bats.map(counters) };
  const closedQ = grid.taxCorrection && grid.taxCorrection.q;
  const r = TaxCorrection.tick(grid.taxCorrection, snap, { nowMs, tz: grid.timeZone, config: config || null });
  const quarterClosed = r.state.q !== (grid.taxCorrection && grid.taxCorrection.q);
  grid.taxCorrection = r.state;
  if (quarterClosed) grid.markStoreDirty('taxCorrection');
  const known = config !== undefined;
  const gridAdded = known ? await setOn(grid, !!config, () => grid.wantedCapabilities()).catch((err) => grid.error(err)) : false;
  if (quarterClosed || gridAdded) await showMoney(grid, r.state.money);
  for (const bat of bats) {
    const added = known && typeof bat.correctCapabilities === 'function'
      ? await setOn(bat, !!config, () => bat.correctCapabilities()).catch((err) => bat.error(err)) : false;
    if (added) await showMoney(bat, (bat.getStoreValue('taxRefund') || {}).money);
    const share = r.perBattery[bat.getData().id] || 0;
    if (share || r.rolled) await addToBattery(bat, r.refund * share, closedQ || nowMs, nowMs).catch((err) => bat.error(err));
  }
  if (r.refund) grid.log(`[Tax refund] +${r.refund.toFixed(4)} (month ${r.state.money.month.toFixed(2)}, charged ${r.state.a.toFixed(2)} kWh, exported ${r.state.e.toFixed(2)} kWh)`);
  return r.refund;
};

const planInput = (homey, config, nowMs, startMs, slotMin, slots, tz) => {
  if (!config) return null;
  const grid = GridConnection.gridDevice(homey);
  const balance = TaxCorrection.planBalance(grid && grid.taxCorrection, nowMs, tz);
  return {
    perKwh: config.perKwh,
    c: config.c,
    a: Math.round(balance.a * 1000) / 1000,
    e: Math.round(balance.e * 1000) / 1000,
    nextMonthIdx: TaxCorrection.nextMonthIdx(startMs, slotMin, slots, tz),
  };
};

module.exports = {
  isOn,
  configFor,
  extraCaps,
  withoutExtras,
  setOn,
  showMoney,
  addToBattery,
  takePending,
  subtractMoney,
  tickGrid,
  planInput,
};
