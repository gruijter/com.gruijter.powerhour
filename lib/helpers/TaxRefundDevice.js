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

const ON_KEY = 'taxRefundOn';
const MONEY_KEY = 'taxRefund';

const isOn = (device) => !!device.getStoreValue(ON_KEY);

const extraCaps = (device) => (isOn(device) ? TaxCorrection.CAPS : []);

const withoutExtras = (caps) => caps.filter((cap) => !TaxCorrection.CAPS.includes(cap));

const setOn = async (device, on, wanted) => {
  if (isOn(device) === !!on) return false;
  await device.setStoreValue(ON_KEY, !!on);
  device.log(`tax refund ${on ? 'on' : 'off'}`);
  await DeviceMigrator.migrateCapabilities(device, wanted());
  if (on && typeof device.syncMoneyUnits === 'function') await device.syncMoneyUnits();
  return !!on;
};

const showMoney = async (device, money) => {
  if (!isOn(device)) return;
  for (const [cap, value] of Object.entries(TaxCorrection.capValues(money))) {
    if (device.hasCapability(cap)) await device.setCapability(cap, Math.round(value * 10000) / 10000).catch((err) => device.error(err));
  }
};

const addToBattery = async (battery, amount, nowMs) => {
  const state = battery.getStoreValue(MONEY_KEY) || {};
  const next = TaxCorrection.addMoney(state.money, amount, nowMs, battery.timeZone || battery.homey.clock.getTimezone(), state);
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
  const r = TaxCorrection.tick(grid.taxCorrection, snap, { nowMs, tz: grid.timeZone, config });
  const quarterClosed = r.state.q !== (grid.taxCorrection && grid.taxCorrection.q);
  grid.taxCorrection = r.state;
  if (quarterClosed) grid.markStoreDirty('taxCorrection');
  const gridAdded = await setOn(grid, !!config, () => grid.wantedCapabilities());
  if (quarterClosed || gridAdded) await showMoney(grid, r.state.money);
  for (const bat of bats) {
    const added = typeof bat.correctCapabilities === 'function'
      ? await setOn(bat, !!config, () => bat.correctCapabilities()).catch((err) => bat.error(err)) : false;
    if (added) await showMoney(bat, (bat.getStoreValue('taxRefund') || {}).money);
    const share = r.perBattery[bat.getData().id] || 0;
    if (share || r.rolled) await addToBattery(bat, r.refund * share, nowMs).catch((err) => bat.error(err));
  }
  if (r.refund) grid.log(`[Tax refund] +${r.refund.toFixed(4)} (month ${r.state.money.month.toFixed(2)}, charged ${r.state.a.toFixed(2)} kWh, exported ${r.state.e.toFixed(2)} kWh)`);
  return r.refund;
};

const planInput = (homey, config, nowMs, startMs, slotMin, slots, tz) => {
  if (!config) return null;
  const grid = (() => {
    try {
      return homey.drivers.getDriver('grid').getDevices()[0] || null;
    } catch {
      return null;
    }
  })();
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
