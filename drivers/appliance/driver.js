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

const crypto = require('crypto');
const PowerDriver = require('../power/driver');
const ApplianceCaps = require('../../lib/helpers/ApplianceCaps');
const PairSetup = require('../../lib/helpers/PairSetup');

const PLUGS_PER_APPLIANCE = 3;

const STEPS = [
  { id: 'meter', ids: ['use_measure_source'], roles: true },
  { id: 'appliance', ids: ['appliance_windows', 'smart_start'] },
  { id: 'price', ids: ['tariff_update_group', 'tariff', 'tariff_export', 'currency', 'markup_month', 'markup_day', 'markup_hour'], repairOnlyIds: ['markup_month', 'markup_day', 'markup_hour'] },
  { id: 'advanced', ids: ['tariff_type', 'decimals_meter'], repairOnly: true },
];

const driverSpecifics = {
  ...PowerDriver.driverSpecifics,
  driverId: 'appliance',
  setup: {
    ...PowerDriver.driverSpecifics.setup,
    settings: STEPS.flatMap((st) => st.ids),
    steps: STEPS,
    skipFoundRoles: false,
  },
};

class ApplianceDriver extends PowerDriver {

  driverSpecifics() {
    return driverSpecifics;
  }

  static applianceMode(settings = {}) {
    return settings.source_device_type === 'Homey device' ? 'plan' : 'off';
  }

  static setupMode() {
    return 'plan';
  }

  setupSettings() {
    return this.ds.setup.settings;
  }

  sourceSettingIds() {
    return [...super.sourceSettingIds(), 'appliance_device_id', 'appliance_device_name'];
  }

  sourceKey(settings) {
    return settings.appliance_device_id ? `${settings.appliance_device_id}|${settings.homey_device_id || 'none'}` : null;
  }

  sourceName(dev) {
    return dev.settings.appliance_device_name || dev.settings.homey_device_name;
  }

  async setupProposals(dev) {
    const proposal = await super.setupProposals(dev);
    return proposal.appliance_windows ? { appliance_windows: proposal.appliance_windows } : {};
  }

  async setupRoles(dev, stored) {
    const roles = await super.setupRoles(dev, stored);
    const appliance = await PairSetup.apiDevice(this, dev.settings.appliance_device_id);
    if (!roles || !appliance) return roles;
    const chosen = (stored && stored.appliance && stored.appliance.deviceId === appliance.id && stored.appliance.caps) || {};
    const smartRows = ApplianceCaps.applianceCapRows(appliance, chosen, (key) => this.homey.__(`repair.${key}`))
      .filter((item) => item.auto || item.selected !== 'auto' || item.options.length);
    return {
      ...roles,
      text: `${appliance.name}, ${roles.text}`,
      items: [...roles.items, ...smartRows],
      pairHidden: false,
    };
  }

  setupStored(device) {
    return { ...(device.getStoreValue('sourceCaps') || {}), appliance: device.getStoreValue('applianceCaps') };
  }

  setupStore(deviceId, caps, dev) {
    const smart = Object.fromEntries(Object.entries(caps).filter(([key]) => key.startsWith('smart_'))
      .map(([key, id]) => [key.slice('smart_'.length), id]));
    const meter = Object.fromEntries(Object.entries(caps).filter(([key]) => !key.startsWith('smart_')));
    const stores = [{ key: 'sourceCaps', value: { sourceId: deviceId, caps: meter } }];
    const applianceId = dev && dev.settings.appliance_device_id;
    if (applianceId) stores.push({ key: 'applianceCaps', value: { deviceId: applianceId, caps: smart } });
    return stores;
  }

  async discoverDevices() {
    let api;
    try {
      api = this.homey.app.api;
    } catch {
    }
    if (!api) throw new Error(this.homey.__('error_homey_api_not_ready'));
    const all = Object.values(await api.devices.getDevices({ $timeout: 15000 }).catch((err) => this.error(err)) || {})
      .filter((d) => !(d.driverId || '').includes('com.gruijter.powerhour'));
    const appliances = all.filter((d) => ApplianceCaps.isSmartAppliance(d));
    const plugs = all.filter((d) => !appliances.includes(d) && !PowerDriver.noAppliance(d) && this.checkDeviceCompatibility(d).found);
    const randomId = crypto.randomBytes(3).toString('hex');
    const list = [];
    appliances.forEach((appliance) => {
      plugs.map((plug) => ({ plug, score: ApplianceCaps.plugScore(appliance, plug) }))
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, PLUGS_PER_APPLIANCE)
        .forEach(({ plug, score }) => {
          const compat = this.checkDeviceCompatibility(plug);
          const settings = {
            ...this.getDeviceSettings(plug),
            appliance_device_id: appliance.id,
            appliance_device_name: appliance.name,
            appliance_mode: 'plan',
            use_measure_source: !!compat.useMeasureSource,
          };
          list.push({
            device: {
              name: `${appliance.name} (${plug.name})`,
              data: { id: `PH_${this.ds.driverId}_${appliance.id}_${plug.id}_${randomId}` },
              settings,
              store: { applianceCaps: { deviceId: appliance.id, caps: {} } },
              capabilities: this.capabilitiesFor(settings),
            },
            score,
          });
        });
    });
    return PairSetup.sortByScore(list);
  }

}

module.exports = ApplianceDriver;
