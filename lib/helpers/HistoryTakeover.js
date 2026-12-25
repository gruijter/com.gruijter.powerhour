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

const FixValues = require('./FixValues');
const MoneyUnit = require('./MoneyUnit');

const KIND = 'takeover:';
const GROUPS = [['power', 'grid', 'solar', 'evCharger'], ['gas'], ['water'], ['heat']];
const PERIODS = ['this_year', 'last_year', 'this_month', 'last_month'];
const MIN_GAIN = 1.01;

const camel = (period) => period.replace('this_', '').replace(/_(.)/, (m, c) => c.toUpperCase());
const moneyCap = (period) => `meter_money_${period}`;
const readingKey = (period) => `lastReading${period === 'this_year' ? 'Year' : 'Month'}`;
const num = (device, cap) => {
  const value = cap && device.hasCapability(cap) ? device.getCapabilityValue(cap) : null;
  return typeof value === 'number' ? value : null;
};

const sameSource = (a, b) => {
  const id = a.getSettings().homey_device_id;
  if (!id || id !== b.getSettings().homey_device_id) return false;
  const [ga, gb] = [a.sourceCapGroup || {}, b.sourceCapGroup || {}];
  return ['p1', 'n1'].every((role) => !ga[role] || !gb[role] || ga[role] === gb[role]);
};

const gains = (device, other) => PERIODS.filter((period) => {
  const own = num(device, device.ds.cmap[period]);
  const old = num(other, other.ds.cmap[period]);
  return old !== null && old !== 0 && (own === null || own === 0 || (own * old > 0 && Math.abs(old) > Math.abs(own) * MIN_GAIN));
});

const candidates = (device) => {
  const group = GROUPS.find((ids) => ids.includes(device.driver.id));
  if (!group || device.getSettings().v2x || !device.lastReadingYear || !device.lastReadingMonth) return [];
  return group.flatMap((id) => {
    try {
      return device.homey.drivers.getDriver(id).getDevices();
    } catch {
      return [];
    }
  }).filter((d) => d !== device && d.ds && d.ds.cmap && !d.getSettings().v2x && sameSource(device, d))
    .map((other) => ({ other, periods: gains(device, other) })).filter(({ periods }) => periods.length);
};

const kinds = (device) => candidates(device).map(({ other, periods }) => {
  const { currency, decimals } = MoneyUnit.get(device);
  const sameCurrency = MoneyUnit.get(other).currency === currency;
  const fields = periods.flatMap((period) => {
    const label = `repair.fix_${period}`;
    const cap = device.ds.cmap[period];
    const kwh = FixValues.field(device, `total_${period}`, num(device, cap), FixValues.unitOf(device, cap), 4, label);
    const out = [{ ...kwh, take: FixValues.field(device, '', num(other, other.ds.cmap[period]), '', 4, label).value }];
    const money = num(other, moneyCap(period));
    if (sameCurrency && money !== null && device.hasCapability(moneyCap(period))) {
      out.push({
        ...FixValues.field(device, `money_${period}`, num(device, moneyCap(period)), currency, decimals, label),
        take: FixValues.field(device, '', money, '', decimals, label).value,
      });
    }
    return out;
  });
  return {
    id: `${KIND}${other.getId()}`,
    label: device.homey.__('repair.fix_takeover', { name: other.getName() }),
    info: device.homey.__('repair.fix_takeover_info'),
    fields,
  };
});

const apply = async (device, kind, values) => {
  const found = candidates(device).find(({ other }) => `${KIND}${other.getId()}` === kind);
  if (!found) throw Error(device.homey.__('error_device_corrupt'));
  const parsed = FixValues.parse(device, values, PERIODS.flatMap((p) => [`total_${p}`, `money_${p}`]));
  const pick = (prefix) => Object.fromEntries(PERIODS.filter((p) => parsed[`${prefix}_${p}`] !== undefined).map((p) => [p, parsed[`${prefix}_${p}`]]));
  const totals = pick('total');
  const money = pick('money');
  const { cmap } = device.ds;
  const meter = device.getCapabilityValue(cmap.meter_source || 'meter_power_hidden');
  if (typeof meter !== 'number') throw Error(device.homey.__('error_device_corrupt'));

  for (const [period, total] of Object.entries(totals)) {
    if (period.startsWith('this_')) {
      const key = readingKey(period);
      const {
        hour, day, month, year, meterTm,
      } = found.other[key] || device[key];
      const own = device[key];
      const share = typeof device.meterTotalIntegrated === 'number' && own.totalIntegrated === undefined
        ? { totalIntegrated: device.meterTotalIntegrated - (meter - own.meterValue) } : {};
      device[key] = {
        ...own, ...share, hour, day, month, year, meterTm, meterValue: meter - total,
      };
      await device.setStoreValue(key, device[key]);
    }
    await device.setCapability(cmap[period], total);
  }
  if (money.this_year !== undefined && typeof device.getStoreValue('moneySince') === 'number') {
    await device.setStoreValue('moneySince', Math.min(device.getStoreValue('moneySince'), device.lastReadingYear.meterValue));
  }
  if (Object.keys(money).length) await device.fixMoney(Object.fromEntries(Object.entries(money).map(([p, v]) => [camel(p), v])));
  else await device.updateAvgMoney();
  device.log(`${device.getName()} totals taken over from ${found.other.getName()}`, parsed);
  if (typeof device.onTotalsTakenOver === 'function') {
    device.onTotalsTakenOver(totals, money).catch((err) => device.error(err));
  }
};

module.exports = {
  KIND,
  kinds,
  apply,
};
