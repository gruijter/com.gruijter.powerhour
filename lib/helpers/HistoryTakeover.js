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
const MeterHelpers = require('./MeterHelpers');
const MinMaxTracker = require('./MinMaxTracker');
const MoneyUnit = require('./MoneyUnit');
const { text } = require('./PairSetup');

const KIND = 'takeover_';
const GROUPS = [['power', 'grid', 'solar', 'evCharger'], ['gas'], ['water'], ['heat']];
const PERIODS = ['this_year', 'last_year', 'this_month', 'last_month'];
const MIN_GAIN = 1.01;
const MIN_READING = 10;
const MAX_READING_GAP = 1;
const EXTREMES = ['year', 'month'].flatMap((period) => ['max', 'min'].map((side) => ({ id: `${side}_${period}`, period, side })));

const proposals = new WeakMap();

const camel = (period) => period.replace('this_', '').replace(/_(.)/, (m, c) => c.toUpperCase());
const moneyCap = (period) => `meter_money_${period}`;
const readingKey = (period) => `lastReading${period === 'this_year' ? 'Year' : 'Month'}`;
const num = (device, cap) => {
  const value = cap && device.hasCapability(cap) ? device.getCapabilityValue(cap) : null;
  return typeof value === 'number' ? value : null;
};

const reading = (device) => num(device, device.ds.cmap.meter_source || 'meter_power_hidden');

const wattCap = (device) => {
  const group = device.sourceCapGroup || {};
  if ('measure' in group) return group.p1 ? null : group.measure;
  return device.getSettings().use_measure_source ? device.sourceWattCap || 'measure_power' : null;
};

const suffix = (cap) => cap.split('.')[1] || '';

const sameReading = (a, b) => {
  const [ra, rb] = [reading(a), reading(b)];
  return ra !== null && rb !== null && Math.abs(ra) > MIN_READING && Math.abs(ra - rb) < MAX_READING_GAP;
};

const sameSource = (a, b) => {
  const id = a.getSettings().homey_device_id;
  if (!id || id !== b.getSettings().homey_device_id) return false;
  const [wa, wb] = [wattCap(a), wattCap(b)];
  if (wa && wb) return wa === wb;
  const [ga, gb] = [a.sourceCapGroup || {}, b.sourceCapGroup || {}];
  if (wa || wb) {
    const meter = wa ? gb : ga;
    return (!!meter.p1 && !meter.n1 && suffix(meter.p1) === suffix(wa || wb)) || sameReading(a, b);
  }
  const known = [ga, gb].every((group) => group.p1 || group.n1);
  if (known && !ga.n1 === !gb.n1) return ['p1', 'n1'].every((role) => (ga[role] || null) === (gb[role] || null));
  return sameReading(a, b);
};

const isCurrent = (device, other, period) => {
  const now = device.lastReadingDay;
  const stamp = other[readingKey(`this_${period}`)];
  if (!now || !stamp) return false;
  const start = MeterHelpers.periodStarts(new Date(now.year, now.month, now.day), device.startDay, device.startMonth)[period];
  return stamp.year * 12 + stamp.month >= start.getFullYear() * 12 + start.getMonth();
};

const gains = (device, other) => PERIODS.filter((period) => {
  if (!isCurrent(device, other, period.slice(5))) return false;
  const own = num(device, device.ds.cmap[period]);
  const old = num(other, other.ds.cmap[period]);
  return old !== null && old !== 0 && (own === null || own === 0 || (own * old > 0 && Math.abs(old) > Math.abs(own) * MIN_GAIN));
});

const moneyGains = (device, own, old) => {
  if (!old) return false;
  const net = device.driver.id === 'grid' || !!(device.sourceCapGroup || {}).n1;
  return net || !own || Math.abs(old) >= Math.abs(own);
};

const extremeCap = (device, { side, period }) => `${device.ds.cmap.minMaxPrefix || 'measure_watt'}_${side}.${period}`;

const wider = (own, value, side) => typeof own !== 'number' || (side === 'max' ? value > own : value < own);

const extremes = (device, other) => {
  const [own, old] = [device.lastMinMax, other.lastMinMax];
  if (!MinMaxTracker.hasShape(own) || !MinMaxTracker.hasShape(old)) return [];
  return EXTREMES.filter((e) => {
    const [a, b] = [own[e.period], old[e.period]];
    if (!device.hasCapability(extremeCap(device, e)) || typeof b[e.side] !== 'number') return false;
    if (a.year !== b.year || (e.period === 'month' && a.month !== b.month)) return false;
    return wider(a[e.side], b[e.side], e.side);
  });
};

const extremeField = (device, other, e) => {
  const cap = extremeCap(device, e);
  const options = (device.driver.manifest && device.driver.manifest.capabilitiesOptions) || {};
  const round = (value) => (typeof value === 'number' ? Math.round(value * 10) / 10 : '');
  return {
    id: e.id,
    label: text(device.homey, (options[cap] || {}).title),
    value: round(device.lastMinMax[e.period][e.side]),
    unit: FixValues.unitOf(device, cap) || FixValues.unitOf(device, cap.split('.')[0]),
    take: round(other.lastMinMax[e.period][e.side]),
  };
};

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
    if (sameCurrency && device.hasCapability(moneyCap(period)) && moneyGains(device, num(device, moneyCap(period)), money)) {
      out.push({
        ...FixValues.field(device, `money_${period}`, num(device, moneyCap(period)), currency, decimals, label),
        take: FixValues.field(device, '', money, '', decimals, label).value,
      });
    }
    return out;
  });
  fields.push(...extremes(device, other).map((e) => extremeField(device, other, e)));
  const id = `${KIND}${other.getId()}`;
  if (!proposals.has(device)) proposals.set(device, {});
  proposals.get(device)[id] = Object.fromEntries(fields.map((f) => [f.id, f.take]));
  return {
    id,
    label: device.homey.__('repair.fix_takeover', { name: other.getName() }),
    info: device.homey.__('repair.fix_takeover_info'),
    title: device.homey.__('repair.takeover_title'),
    apply: device.homey.__('repair.takeover_apply'),
    fields,
  };
});

const apply = async (device, kind, values) => {
  const found = candidates(device).find(({ other }) => `${KIND}${other.getId()}` === kind);
  if (!found) throw Error(device.homey.__('error_device_corrupt'));
  const parsed = FixValues.parse(device, values, PERIODS.flatMap((p) => [`total_${p}`, `money_${p}`]).concat(EXTREMES.map((e) => e.id)));
  const pick = (prefix) => Object.fromEntries(PERIODS.filter((p) => parsed[`${prefix}_${p}`] !== undefined).map((p) => [p, parsed[`${prefix}_${p}`]]));
  const { cmap } = device.ds;
  const proposal = (proposals.get(device) || {})[kind] || {};
  const edited = (id) => proposal[id] !== undefined && proposal[id] !== parsed[id];
  const less = PERIODS.filter((p) => parsed[`total_${p}`] !== undefined && !edited(`total_${p}`)
    && Math.abs(parsed[`total_${p}`]) < Math.abs(num(device, cmap[p]) || 0));
  less.forEach((p) => {
    delete parsed[`total_${p}`];
    delete parsed[`money_${p}`];
  });
  const totals = pick('total');
  const money = pick('money');
  const meter = device.getCapabilityValue(cmap.meter_source || 'meter_power_hidden');
  if (typeof meter !== 'number') throw Error(device.homey.__('error_device_corrupt'));
  if (typeof device.stopHistoryRestore === 'function') await device.stopHistoryRestore();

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
  const taken = EXTREMES.filter((e) => parsed[e.id] !== undefined && MinMaxTracker.hasShape(device.lastMinMax)
    && (edited(e.id) || wider(device.lastMinMax[e.period][e.side], parsed[e.id], e.side)));
  for (const e of taken) {
    device.lastMinMax[e.period][e.side] = parsed[e.id];
    await device.setCapability(extremeCap(device, e), parsed[e.id]);
  }
  if (taken.length) await device.setStoreValue('lastMinMax', device.lastMinMax);
  if (money.this_year !== undefined && typeof device.getStoreValue('moneySince') === 'number') {
    await device.setStoreValue('moneySince', Math.min(device.getStoreValue('moneySince'), device.lastReadingYear.meterValue));
  }
  if (Object.keys(money).length) await device.fixMoney(Object.fromEntries(Object.entries(money).map(([p, v]) => [camel(p), v])));
  else await device.updateAvgMoney();
  device.log(`${device.getName()} totals taken over from ${found.other.getName()}`, parsed);
  if (typeof device.onTotalsTakenOver === 'function') {
    device.onTotalsTakenOver(totals, money, found.other).catch((err) => device.error(err));
  }
};

module.exports = {
  KIND,
  kinds,
  apply,
};
