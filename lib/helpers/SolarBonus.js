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

const DAY_MIN = 24 * 60;

const num = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);

const minutesOf = (text) => {
  const parts = text.split(':');
  if (parts.length > 2 || parts.some((p) => p === '')) return null;
  const h = Number(parts[0]);
  const m = parts.length === 2 ? Number(parts[1]) : 0;
  if (!Number.isInteger(h) || h < 0 || h > 24 || ![0, 15, 30, 45].includes(m) || (h === 24 && m)) return null;
  return h * 60 + m;
};

const parseWindows = (val) => {
  const v = String(val || '').replace(/\s/g, '');
  if (!v) return null;
  const parts = v.split(';');
  if (parts.length !== 12) throw new Error('Invalid bonus windows');
  return parts.map((part) => {
    if (part === '' || part === '-') return null;
    const [from, to, rest] = part.split('-');
    const a = minutesOf(from || '');
    const b = minutesOf(to || '');
    if (rest !== undefined || a === null || b === null || b < a) throw new Error('Invalid bonus windows');
    return b > a ? [a, b] : null;
  });
};

const isActive = (settings) => !!settings.export_bonus && num(settings.export_bonusPercent) > 0;

const inWindow = (windows, local) => {
  if (!windows) return true;
  const w = windows[local.getMonth()];
  if (!w) return false;
  const min = local.getHours() * 60 + local.getMinutes();
  return min >= w[0] && min < Math.min(w[1], DAY_MIN);
};

const bonusFn = (settings) => {
  if (!isActive(settings)) return null;
  const share = num(settings.export_bonusPercent) / 100;
  const vatFactor = 1 + num(settings.export_vat) / 100;
  const max = num(settings.export_bonusMax);
  const windows = parseWindows(settings.export_bonusWindows);
  return (market, local) => {
    if (!(market > 0) || !inWindow(windows, local)) return 0;
    const base = market * vatFactor;
    return share * (max > 0 ? Math.min(base, max) : base);
  };
};

const exportedKwh = (homey, group) => {
  let total = null;
  try {
    homey.drivers.getDriver('grid').getDevices()
      .filter((d) => !d.isDeleted && Number(d.getSettings().tariff_update_group) === Number(group))
      .forEach((d) => {
        const cap = d.hasCapability('meter_kwh_this_contract.exported') && d.contractStart
          ? 'meter_kwh_this_contract.exported' : 'meter_kwh_this_year.exported';
        const kwh = d.hasCapability(cap) ? d.getCapabilityValue(cap) : null;
        if (typeof kwh === 'number') total = (total || 0) + Math.abs(kwh);
      });
  } catch {
    return null;
  }
  return total;
};

const capReached = (homey, settings) => {
  const max = num(settings.export_bonusKwh);
  if (!(max > 0)) return false;
  const kwh = exportedKwh(homey, settings.tariff_update_group);
  return typeof kwh === 'number' && kwh >= max;
};

const forMeters = (args) => {
  if (!args || !Array.isArray(args.solarExportPricesNextHours)) return args;
  return {
    ...args,
    exportPricesNextHours: args.solarExportPricesNextHours,
    exportTariff: args.solarExportTariff !== undefined ? args.solarExportTariff : args.exportTariff,
  };
};

module.exports = {
  parseWindows,
  isActive,
  bonusFn,
  capReached,
  forMeters,
};
