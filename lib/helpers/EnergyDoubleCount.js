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

const SetupNotice = require('./SetupNotice');

const SETTINGS_KEY = 'energyDoubleCount';
const NOTICE_KEY = 'energy_double_count';
const SHARE = 1.2;
const MARGIN_KWH = 0.5;
const DAYS = 3;
const DAY_MS = 24 * 3600 * 1000;

const dayKey = (ms, timeZone) => new Date(ms).toLocaleDateString('en-CA', { timeZone });
const shiftDay = (key, days) => new Date(Date.parse(key) + days * DAY_MS).toISOString().slice(0, 10);

const usesConsumed = (settings = {}) => settings.homey_energy === 'totalConsumed'
  && typeof settings.source_device_type === 'string' && settings.source_device_type.includes('Homey Energy');

const users = (homey) => {
  try {
    return homey.drivers.getDriver('power').getDevices().filter((d) => !d.isDeleted && usesConsumed(d.getSettings()));
  } catch {
    return [];
  }
};

const readState = (homey) => {
  const s = homey.settings.get(SETTINGS_KEY);
  return s && typeof s === 'object' ? s : { day: null, bad: 0 };
};

const n = (v) => (typeof v === 'number' ? v : 0);

const hasDevices = (homey, driverId) => {
  try {
    return homey.drivers.getDriver(driverId).getDevices().some((d) => !d.isDeleted);
  } catch {
    return false;
  }
};

const complete = (electricity, { solar = false, battery = false } = {}) => {
  const generated = n(electricity.generatedPeriod);
  const discharged = n(electricity.batteryDischargedPeriod);
  if (n(electricity.exportedPeriod) > generated + discharged + MARGIN_KWH) return false;
  if (solar && generated <= 0) return false;
  if (battery && discharged <= 0 && n(electricity.batteryChargedPeriod) <= 0) return false;
  return true;
};

const isDoubled = (electricity, known = {}) => {
  if (!electricity || typeof electricity.consumedPeriod !== 'number' || typeof electricity.importedPeriod !== 'number') return null;
  if (!complete(electricity, known)) return false;
  const home = electricity.importedPeriod - n(electricity.exportedPeriod) + n(electricity.generatedPeriod)
    + n(electricity.batteryDischargedPeriod) - n(electricity.batteryChargedPeriod);
  return electricity.consumedPeriod > Math.max(0, home) * SHARE + MARGIN_KWH;
};

const warned = (homey) => readState(homey).bad >= DAYS;

const warning = (dev) => {
  if (!usesConsumed(dev.getSettings()) || !warned(dev.homey)) return null;
  return dev.homey.__('warning_energy_double_count', { name: dev.getName() });
};

const run = async (homey, now = Date.now()) => {
  const devices = users(homey);
  if (!devices.length) return;
  const yesterday = shiftDay(dayKey(now, homey.clock.getTimezone()), -1);
  const state = readState(homey);
  if (state.day === yesterday) return;
  const api = homey.app && homey.app.api;
  if (!api || !api.energy || typeof api.energy.getReportDay !== 'function') return;
  const report = await api.energy.getReportDay({ date: yesterday }).catch(() => null);
  const doubled = isDoubled(report && report.electricity, { solar: hasDevices(homey, 'solar'), battery: hasDevices(homey, 'battery') });
  if (doubled === null) return;
  const was = state.bad >= DAYS;
  const bad = doubled ? (state.day === shiftDay(yesterday, -1) ? state.bad : 0) + 1 : 0;
  homey.settings.set(SETTINGS_KEY, { day: yesterday, bad });
  if (bad >= DAYS) {
    const names = devices.map((d) => d.getName()).sort().join(', ');
    await SetupNotice.notify(homey, NOTICE_KEY, names, homey.__('warning_energy_double_count', { name: names }), now);
  } else SetupNotice.clear(homey, NOTICE_KEY);
  if (was !== (bad >= DAYS)) devices.forEach((d) => d.updateWarning().catch((err) => d.error(err)));
};

module.exports = {
  run, warning, isDoubled,
};
