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

const ROLE_DRIVERS = ['grid', 'solar', 'battery', 'evCharger', 'power', 'appliance'];
const SAME_DRIVER = ['solar', 'battery', 'evCharger', 'power', 'appliance'];
const APPLIANCE_DRIVERS = ['power', 'appliance'];

const driverOf = (homey, id) => {
  try {
    return homey.drivers.getDriver(id);
  } catch {
    return null;
  }
};

const isAppliance = (homey, settings, driverId = 'power') => {
  const drv = driverOf(homey, driverId);
  return !!(drv && typeof drv.constructor.applianceMode === 'function' && drv.constructor.applianceMode(settings) !== 'off');
};

const sourceId = (homey, driverId, settings = {}) => {
  if (!ROLE_DRIVERS.includes(driverId) || !settings.homey_device_id) return null;
  if (settings.source_device_type !== undefined && settings.source_device_type !== 'Homey device') return null;
  if (APPLIANCE_DRIVERS.includes(driverId) && !isAppliance(homey, settings, driverId)) return null;
  return settings.homey_device_id;
};

const entries = (homey) => {
  const list = [];
  ROLE_DRIVERS.forEach((driverId) => {
    const drv = driverOf(homey, driverId);
    if (!drv) return;
    drv.getDevices().forEach((dev) => {
      if (dev.isDeleted || dev.isDestroyed) return;
      try {
        const settings = dev.getSettings();
        const id = sourceId(homey, driverId, settings);
        if (!id) return;
        const key = typeof dev.sourceKey === 'function' ? dev.sourceKey() : id;
        list.push({
          dev, driverId, id, key,
        });
      } catch {
      }
    });
  });
  return list;
};

const crossOthers = (list, own) => list.filter((e) => e.dev !== own.dev && e.id === own.id
  && (APPLIANCE_DRIVERS.includes(own.driverId) ? !APPLIANCE_DRIVERS.includes(e.driverId) : APPLIANCE_DRIVERS.includes(e.driverId)));

const names = (list) => list.map((e) => e.dev.getName()).sort((a, b) => a.localeCompare(b)).join(', ');

const countedBy = (homey, settings, self = null) => {
  const id = sourceId(homey, 'power', settings);
  if (!id) return null;
  const hit = entries(homey).find((e) => e.dev !== self && e.id === id);
  return hit ? hit.dev.getName() : null;
};

const warning = (dev) => {
  const { homey } = dev;
  const driverId = dev.driver && dev.driver.id;
  const list = entries(homey);
  const own = list.find((e) => e.dev === dev);
  if (!own) return null;
  const sameKey = `source|${driverId}|${own.key}`;
  const same = SAME_DRIVER.includes(driverId) ? list.filter((e) => e.driverId === driverId && e.key === own.key) : [];
  if (same.length > 1) {
    const devices = names(same);
    const text = homey.__(driverId === 'evCharger' ? 'warning_same_charger' : 'warning_same_source', { devices });
    SetupNotice.notify(homey, sameKey, devices, text).catch(() => {});
    return text;
  }
  SetupNotice.clear(homey, sameKey);
  const crossKey = `double|${own.id}`;
  const others = crossOthers(list, own);
  if (!others.length) {
    SetupNotice.clear(homey, crossKey);
    return null;
  }
  const devices = names([own, ...others]);
  const text = homey.__('warning_double_source', { devices });
  const all = names(list.filter((e) => e.id === own.id && crossOthers(list, e).length));
  SetupNotice.notify(homey, crossKey, all, homey.__('warning_double_source', { devices: all })).catch(() => {});
  return text;
};

const refreshAll = (homey, except = null) => {
  homey.setTimeout(() => {
    ROLE_DRIVERS.forEach((driverId) => {
      const drv = driverOf(homey, driverId);
      if (!drv) return;
      drv.getDevices().forEach((d) => {
        if (d !== except && !d.isDestroyed && !d.isDeleted && typeof d.updateWarning === 'function') d.updateWarning().catch((err) => d.error(err));
      });
    });
  }, 1000);
};

module.exports = {
  warning, refreshAll, countedBy, sourceId,
};
