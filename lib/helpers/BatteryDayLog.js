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

const DayLog = require('./DayLog');
const SolarHistory = require('./SolarHistory');

const DAY_MS = 24 * 60 * 60 * 1000;

const acrossJumps = (values, points, jumps) => values && values.map((v, i) => {
  if (typeof v !== 'number') return v;
  if (jumps.some((j) => Math.abs(points[i] - j.tm) < DAY_MS)) return null;
  return jumps.reduce((sum, j) => (points[i] < j.tm ? sum + j.delta : sum), v);
});

const powerOf = (dev, field) => {
  const group = dev.sourceCapGroup || {};
  const single = field === 'charged' ? group.chargePower : group.dischargePower;
  if (single) return { cap: single, direction: 1 };
  const cap = group.newMeasurePower || group.power;
  if (!cap || (group.newMeasurePower && group.chargingState)) return null;
  const sign = !group.newMeasurePower && dev.sourcePowerInvert ? -1 : 1;
  return { cap, direction: field === 'charged' ? sign : -sign, twoWay: true };
};

const log = DayLog.create({
  key: 'batteryDayLog',
  historyKey: 'batteryDayLogFilled',
  fillVersion: 3,
  meterVersion: 2,
  usesPower: (dev) => [['charged', 'meterCharging'], ['discharged', 'meterDischarging']]
    .some(([field, register]) => !dev.sourceMeterLive(register) && powerOf(dev, field)),
  ready: (dev) => !dev.getSettings().homey_device_id || !!dev.sourceCapGroup,
  fields: ['charged', 'discharged'],
  lastDay: { charged: 'meter_kwh_last_day.charged', discharged: 'meter_kwh_last_day.discharged' },
  thisDay: { charged: 'meter_kwh_this_day.charged', discharged: 'meter_kwh_this_day.discharged' },
  meters: async (api, dev, field, points) => {
    const own = await SolarHistory.meterValues(api, dev.getId(), [field === 'charged' ? 'meter_kwh_charging' : 'meter_kwh_discharging'], points);
    const register = field === 'charged' ? 'meterCharging' : 'meterDischarging';
    const cap = dev.sourceMeterLive(register) && dev.sourceCapGroup[register];
    const sourceId = dev.getSettings().homey_device_id;
    const power = !cap && powerOf(dev, field);
    let source = null;
    if (sourceId && cap) source = await SolarHistory.meterValues(api, sourceId, [cap], points);
    else if (sourceId && power) source = await SolarHistory.powerValues(api, dev, points, power);
    return [acrossJumps(own, points, dev.counterJumps(field)), source];
  },
});

module.exports = { ...log, acrossJumps };
