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
const GenericDriver = require('../../lib/genericDeviceDrivers/generic_sum_driver');
const ApplianceCaps = require('../../lib/helpers/ApplianceCaps');
const PairSetup = require('../../lib/helpers/PairSetup');
const ApplianceWindows = require('../../lib/strategies/ApplianceWindows');

const NO_METER = 'none';

const pick = (obj, keys) => Object.fromEntries(keys.filter((key) => obj[key] !== undefined).map((key) => [key, obj[key]]));

const STEPS = [
  { id: 'meter', ids: ['use_measure_source'], roles: true },
  {
    id: 'appliance',
    text: 'smart',
    ids: ['appliance_meter', 'appliance_kwh', 'smart_ready_by', 'smart_max_hours', 'smart_start'],
    repairOnlyIds: ['smart_max_hours'],
  },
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
  },
};

class ApplianceDriver extends PowerDriver {

  driverSpecifics() {
    return driverSpecifics;
  }

  static applianceMode(settings = {}) {
    return settings.appliance_device_id ? 'plan' : 'off';
  }

  static setupMode() {
    return 'plan';
  }

  static estimated(settings = {}) {
    return settings.source_device_type === GenericDriver.SOURCE_ESTIMATE;
  }

  setupSettings(dev) {
    const id = dev && dev.settings && dev.settings.appliance_device_id;
    const device = id && this.getDevices().find((d) => d.getSettings().appliance_device_id === id && d.smartCaps);
    const canStart = device ? !!device.smartCaps.start : (this.canStart || {})[id];
    return canStart === false ? this.ds.setup.settings.filter((s) => s !== 'smart_start') : this.ds.setup.settings;
  }

  sourceSettingIds() {
    return [...super.sourceSettingIds(), 'appliance_device_id', 'appliance_device_name'];
  }

  sourceName(dev) {
    return dev.settings.appliance_device_name || dev.settings.homey_device_name;
  }

  async allDevices() {
    let api;
    try {
      api = this.homey.app.api;
    } catch {
    }
    if (!api) throw new Error(this.homey.__('error_homey_api_not_ready'));
    return Object.values(await api.devices.getDevices({ $timeout: 15000 }).catch((err) => this.error(err)) || {})
      .filter((d) => !(d.driverId || '').includes('com.gruijter.powerhour'));
  }

  async plugsFor(applianceId) {
    const all = await this.allDevices();
    const appliance = all.find((d) => d.id === applianceId) || { name: '' };
    return all.filter((d) => d.id !== applianceId && !ApplianceCaps.isSmartAppliance(d) && !PowerDriver.noAppliance(d)
      && this.checkDeviceCompatibility(d).found)
      .map((plug) => ({ plug, score: ApplianceCaps.plugScore(appliance, plug) }))
      .sort((a, b) => b.score - a.score || a.plug.name.localeCompare(b.plug.name));
  }

  async setupOptions(setting, dev) {
    if (setting.id !== 'appliance_meter') return null;
    const plugs = await this.plugsFor(dev.settings.appliance_device_id).catch(() => []);
    this.plugCache = Object.fromEntries(plugs.map(({ plug }) => [plug.id, {
      name: plug.name, useMeasureSource: !!this.checkDeviceCompatibility(plug).useMeasureSource,
    }]));
    return [{ id: NO_METER, label: this.homey.__('repair.smart_no_meter') },
      ...plugs.map(({ plug }) => ({ id: plug.id, label: plug.name }))];
  }

  viewValue(id, settings, value) {
    if (id !== 'appliance_meter') return super.viewValue(id, settings, value);
    return settings.source_device_type === 'Homey device' ? settings.homey_device_name || settings.homey_device_id : NO_METER;
  }

  setupValue(id, value, dev, current) {
    if (id !== 'appliance_meter') return super.setupValue(id, value, dev, current);
    const s = current.settings || {};
    return s.source_device_type === 'Homey device' && s.homey_device_id ? s.homey_device_id : value;
  }

  async setupProposals(dev) {
    const best = (await this.plugsFor(dev.settings.appliance_device_id).catch(() => []))[0];
    return best && best.score >= 2 ? { appliance_meter: best.plug.id } : {};
  }

  setupParsed(settings, repairing, base) {
    super.setupParsed(settings, repairing, base);
    if (settings.smart_ready_by !== undefined) {
      const times = ApplianceWindows.parseTimes(settings.smart_ready_by);
      if (!times) throw Error(this.homey.__('error_ready_by', { text: settings.smart_ready_by }));
      settings.smart_ready_by = ApplianceWindows.formatTimes(times);
    }
    if (settings.appliance_meter === undefined) return;
    if (settings.appliance_meter === NO_METER) {
      Object.assign(settings, {
        source_device_type: GenericDriver.SOURCE_ESTIMATE, homey_device_id: NO_METER, homey_device_name: '-', use_measure_source: false,
      });
      return;
    }
    const plug = (this.plugCache || {})[settings.appliance_meter];
    if (!plug) {
      delete settings.appliance_meter;
      return;
    }
    Object.assign(settings, { source_device_type: 'Homey device', homey_device_id: settings.appliance_meter });
    if (plug.name) settings.homey_device_name = plug.name;
    if (plug.useMeasureSource) settings.use_measure_source = true;
  }

  async setupRoles(dev, stored) {
    const meter = await super.setupRoles(dev, stored);
    const appliance = await PairSetup.apiDevice(this, dev.settings.appliance_device_id);
    if (!appliance) return meter;
    const chosen = (stored && stored.appliance && stored.appliance.deviceId === appliance.id && stored.appliance.caps) || {};
    const smartRows = ApplianceCaps.applianceCapRows(appliance, chosen, (key) => this.homey.__(`repair.${key}`))
      .filter((item) => item.auto || item.selected !== 'auto' || item.options.length);
    return {
      deviceId: meter ? meter.deviceId : appliance.id,
      title: this.homey.__('repair.setup_caps_title'),
      text: `${appliance.name}. ${this.homey.__('repair.setup_caps_text')}`,
      items: [...(meter ? meter.items : []), ...smartRows],
      pairHidden: (!meter || meter.pairHidden) && !!ApplianceCaps.resolveApplianceCaps(appliance).ready,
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

  onPair(session) {
    PairSetup.registerPair(this, session, () => this.pairList());
  }

  async pairList() {
    const list = await this.discoverDevices();
    if (!list.length) throw Error(this.homey.__('appliance_none_found'));
    return list;
  }

  async discoverDevices(own = null) {
    const randomId = crypto.randomBytes(3).toString('hex');
    const paired = new Set(this.getDevices().filter((dev) => dev !== own).map((dev) => dev.getSettings().appliance_device_id));
    const ownSettings = own ? own.getSettings() : {};
    this.canStart = {};
    return (await this.allDevices()).filter((d) => ApplianceCaps.isSmartAppliance(d) && !paired.has(d.id)).map((appliance) => {
      const meter = appliance.id === ownSettings.appliance_device_id
        ? pick(ownSettings, ['homey_device_id', 'homey_device_name', 'source_device_type', 'use_measure_source'])
        : { homey_device_id: NO_METER, homey_device_name: '-', source_device_type: GenericDriver.SOURCE_ESTIMATE };
      const settings = {
        ...this.getDeviceSettings(appliance),
        ...meter,
        appliance_device_id: appliance.id,
        appliance_device_name: appliance.name,
        appliance_mode: 'plan',
      };
      this.canStart[appliance.id] = !!ApplianceCaps.resolveApplianceCaps(appliance).start;
      return {
        name: appliance.name,
        data: { id: `PH_${this.ds.driverId}_${appliance.id}_${randomId}` },
        settings,
        store: { applianceCaps: { deviceId: appliance.id, caps: {} } },
        capabilities: this.capabilitiesFor(settings),
      };
    });
  }

}

module.exports = ApplianceDriver;
