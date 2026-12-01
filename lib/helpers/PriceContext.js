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

const PriceZones = require('./PriceZones');
const TimeHelpers = require('./TimeHelpers');
const MeterHelpers = require('./MeterHelpers');

const PERIODS = ['day', 'month', 'year', 'contract'];
const DIRECTIONS = ['import', 'export'];
const HOLIDAY_URL = 'https://date.nager.at/api/v3/PublicHolidays';

const parseTiers = (val) => {
  const v = String(val || '').replace(/\s/g, '').replace(/,/g, '.');
  if (!v) return null;
  const tiers = v.split(';').filter(Boolean).map((entry) => {
    const parts = entry.split(':');
    const from = Number(parts[0]);
    const value = Number(parts[1]);
    if (parts.length !== 2 || parts.some((p) => p === '') || !(from >= 0) || !Number.isFinite(value)) throw new Error('Invalid volume tiers');
    return { from, value };
  });
  if (!tiers.length) return null;
  return tiers.sort((a, b) => a.from - b.from);
};

const tierAt = (tiers, kwh) => {
  if (!tiers) return 0;
  let value = 0;
  tiers.forEach((t) => {
    if (kwh >= t.from) ({ value } = t);
  });
  return value;
};

const parseMonths = (val) => {
  const v = String(val || '').replace(/\s/g, '');
  if (!v) return null;
  const [a, b, rest] = v.split('-').map(Number);
  if (rest !== undefined || ![a, b].every((m) => Number.isInteger(m) && m >= 1 && m <= 12)) throw new Error('Invalid months');
  return Array.from({ length: 12 }, (_, i) => {
    const m = i + 1;
    return a <= b ? m >= a && m <= b : m >= a || m <= b;
  });
};

const ymd = (local) => `${local.getFullYear()}-${String(local.getMonth() + 1).padStart(2, '0')}-${String(local.getDate()).padStart(2, '0')}`;

const contractYearStart = (local, ddmm) => MeterHelpers.periodStarts(local, Number(ddmm.slice(0, 2)), Number(ddmm.slice(2, 4)) - 1).year;

const periodKey = (local, period, ddmm) => {
  if (period === 'day') return ymd(local);
  if (period === 'month') return `${local.getFullYear()}-${local.getMonth()}`;
  if (period === 'contract' && ddmm) return ymd(contractYearStart(local, ddmm));
  return `${local.getFullYear()}`;
};

const gridUsage = (homey, group) => {
  const used = { import: {}, export: {}, contract: null };
  let grids;
  try {
    grids = homey.drivers.getDriver('grid').getDevices()
      .filter((d) => !d.isDeleted && Number(d.getSettings().tariff_update_group) === Number(group));
  } catch {
    return used;
  }
  grids.forEach((d) => {
    if (!used.contract && d.contractStart) used.contract = d.contractStart;
  });
  grids.forEach((d) => {
    DIRECTIONS.forEach((dir) => PERIODS.forEach((period) => {
      const p = period === 'contract' && !(used.contract && d.contractStart) ? 'year' : period;
      const cap = `meter_kwh_this_${p}.${dir}ed`;
      const kwh = d.hasCapability(cap) ? d.getCapabilityValue(cap) : null;
      if (typeof kwh === 'number') used[dir][period] = (used[dir][period] || 0) + Math.abs(kwh);
    }));
  });
  return used;
};

const holidayCountry = (homey, settings) => {
  let country = null;
  try {
    country = PriceZones.countryOf(homey.clock.getTimezone(), [homey.geolocation.getLatitude(), homey.geolocation.getLongitude()]);
  } catch {
    country = null;
  }
  return country || PriceZones.countryOfZone(settings.biddingZone);
};

const fetchHolidays = async (country, year) => {
  const res = await fetch(`${HOLIDAY_URL}/${year}/${country}`, { signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`holidays ${country} ${year}: ${res.status}`);
  const list = await res.json();
  return list.filter((h) => h.global && /^\d{4}-\d{2}-\d{2}$/.test(h.date)).map((h) => h.date);
};

const updateHolidays = async (device) => {
  const settings = device.getSettings();
  if (!settings.holidaysAsWeekend) return false;
  const country = holidayCountry(device.homey, settings);
  if (!country) return false;
  const stored = device.getStoreValue('holidays') || {};
  const days = stored.country === country ? { ...stored.days } : {};
  const year = TimeHelpers.toLocalDate(new Date(), device.timeZone || 'UTC').getFullYear();
  let changed = stored.country !== country;
  let failed = null;
  for (const y of [year, year + 1]) {
    if (Array.isArray(days[y])) continue;
    try {
      days[y] = await fetchHolidays(country, y);
      changed = true;
    } catch (err) {
      failed = failed || err;
    }
  }
  Object.keys(days).filter((y) => Number(y) < year).forEach((y) => {
    delete days[y];
    changed = true;
  });
  if (changed) await device.setStoreValue('holidays', { country, days });
  if (failed) {
    if (changed) device.priceContextKey = null;
    throw failed;
  }
  return changed;
};

const holidaySet = (device) => {
  if (!device.getSettings().holidaysAsWeekend) return null;
  const stored = device.getStoreValue('holidays');
  if (!stored || !stored.days) return null;
  return new Set(Object.values(stored.days).flat());
};

const build = (device) => {
  const settings = device.getSettings();
  const usesVolume = ['', 'export_'].some((prefix) => String(settings[`${prefix}volumeTiers`] || '').trim())
    || Number(settings.export_bonusKwh) > 0;
  return {
    holidays: holidaySet(device),
    used: usesVolume ? gridUsage(device.homey, settings.tariff_update_group) : null,
    nowLocal: TimeHelpers.toLocalDate(new Date(), device.timeZone || 'UTC'),
  };
};

const keyOf = (ctx, settings) => {
  const now = ctx.nowLocal;
  const tierIdx = (prefix) => {
    const tiers = parseTiers(settings[`${prefix}volumeTiers`]);
    if (!tiers || !ctx.used) return null;
    const period = settings[`${prefix}volumePeriod`] || 'month';
    const kwh = ctx.used[prefix ? 'export' : 'import'][period] || 0;
    return `${periodKey(now, period, ctx.used.contract)}|${tiers.filter((t) => kwh >= t.from).length}`;
  };
  const bonusMax = Number(settings.export_bonusKwh) || 0;
  const bonusOff = bonusMax > 0 && ctx.used ? (ctx.used.export.contract || 0) >= bonusMax : false;
  return JSON.stringify([tierIdx(''), tierIdx('export_'), bonusOff, ctx.holidays ? ctx.holidays.size : 0, ymd(now)]);
};

module.exports = {
  PERIODS,
  parseTiers,
  tierAt,
  parseMonths,
  periodKey,
  ymd,
  build,
  keyOf,
  updateHolidays,
};
