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

const GenericDriver = require('../../lib/genericDeviceDrivers/generic_sum_driver');
const EnergyPollingHelper = require('../../lib/helpers/EnergyPollingHelper');
const SourceCaps = require('../../lib/helpers/SourceCaps');
const SourceConflict = require('../../lib/helpers/SourceConflict');
const EnergyDoubleCount = require('../../lib/helpers/EnergyDoubleCount');
const EvHistory = require('../../lib/helpers/EvHistory');
const ApplianceModel = require('../../lib/strategies/ApplianceModel');
const ApplianceWindows = require('../../lib/strategies/ApplianceWindows');

const PROPOSAL_WAIT_MS = 10000;
const NO_APPLIANCE_CLASSES = ['solarpanel', 'battery', 'evcharger', 'car'];
const CLIMATE_CLASSES = ['heatpump', 'airconditioning', 'heater'];

const MARKUP_IDS = ['markup_month', 'markup_day', 'markup_hour'];

const STEPS = [
  { id: 'meter', ids: ['use_measure_source', 'homey_device_daily_reset'], roles: true },
  { id: 'appliance', ids: ['appliance_mode', 'appliance_ready_by', 'appliance_plan_hours'], repairOnlyIds: ['appliance_plan_hours'] },
  { id: 'price', ids: ['tariff_update_group', 'tariff', 'tariff_export', 'currency', ...MARKUP_IDS], repairOnlyIds: MARKUP_IDS },
  { id: 'year', ids: [], repairOnly: true },
  { id: 'advanced', ids: ['tariff_type', 'decimals_meter'], repairOnly: true },
];

const driverSpecifics = {
  driverId: 'power',
  fallbackMeter: 'meter_power',
  energyCaps: { meter_power: 'meter_power_hidden' },
  originDeviceCapabilities: ['measure_power', 'meter_power', 'meter_power.peak', 'meter_power.consumed', 'meter_power.delivered',
    'meter_power.import', 'meter_power.total_power', 'meter_power.t1', 'meter_power.consumedL1', 'measure_energy_consumption_today'],
  sourceCapGroups: [
    {
      p1: 'meter_power.total_power', p2: null, n1: null, n2: null,
    },
    {
      p1: 'meter_power.t1', p2: 'meter_power.t2', n1: 'meter_power.rt1', n2: 'meter_power.rt2',
    },
    {
      p1: 'meter_power', p2: null, n1: null, n2: null,
    },
    {
      p1: 'meter_power.peak', p2: 'meter_power.offPeak', n1: null, n2: null,
    },
    {
      p1: 'meter_power.consumedL1', p2: 'meter_power.consumedL2', n1: null, n2: null,
    },
    {
      p1: 'meter_power.consumed', p2: null, n1: 'meter_power.generated', n2: null,
    },
    {
      p1: 'meter_power.consumed', p2: null, n1: 'meter_power.returned', n2: null,
    },
    {
      p1: 'meter_power.delivered', p2: null, n1: 'meter_power.returned', n2: null,
    },
    {
      p1: 'meter_power.import', p2: null, n1: 'meter_power.export', n2: null,
    },
    {
      p1: 'measure_energy_consumption_today', p2: null, n1: null, n2: null,
    },
  ],
  deviceCapabilities: ['meter_kwh_last_hour', 'meter_kwh_this_hour', 'meter_kwh_last_day', 'meter_kwh_this_day',
    'meter_kwh_last_month', 'meter_kwh_this_month', 'meter_kwh_last_year', 'meter_kwh_this_year',
    'meter_target_month_to_date', 'meter_target_year_to_date',
    'meter_money_last_hour', 'meter_money_this_hour', 'meter_money_last_day', 'meter_money_this_day',
    'meter_money_last_month', 'meter_money_this_month', 'meter_money_last_year', 'meter_money_this_year',
    'meter_money_this_month_avg', 'meter_money_this_year_avg',
    'meter_tariff', 'meter_power', 'measure_watt_avg',
    'measure_watt_min.day', 'measure_watt_max.day',
    'measure_watt_min.month', 'measure_watt_max.month',
    'measure_watt_min.year', 'measure_watt_max.year'],
  setup: {
    settings: STEPS.flatMap((st) => st.ids),
    steps: STEPS,
    roles: [{ key: 'p1', kind: 'kwh', label: 'p1_low' }, {
      key: 'p2', kind: 'kwh', label: 'p2_normal', optional: true,
    }, {
      key: 'n1', kind: 'kwh', label: 'n1_low', optional: true,
    }, {
      key: 'n2', kind: 'kwh', label: 'n2_normal', optional: true,
    },
    {
      key: 'watt', kind: 'w', label: 'power', watt: true,
    }],
    match: { energy: (energy) => energy.cumulative === true },
    skipFoundRoles: true,
    requirePrice: true,
  },
  chartImages: [
    {
      id: 'applianceToday', prop: 'applianceTodayImage', chartProp: 'chartApplianceToday', titleKey: 'today',
    },
    {
      id: 'applianceTomorrow', prop: 'applianceTomorrowImage', chartProp: 'chartApplianceTomorrow', titleKey: 'tomorrow',
    },
    {
      id: 'applianceNextHours', prop: 'applianceNextHoursImage', chartProp: 'chartApplianceNextHours', titleKey: 'nextHours',
    },
    {
      id: 'applianceWeekly', prop: 'applianceWeeklyImage', chartProp: 'chartApplianceWeekly', titleKey: 'appliance_weekly',
    },
    {
      id: 'applianceProgram', prop: 'applianceProgramImage', chartProp: 'chartApplianceProgram', titleKey: 'appliance_program',
    },
  ],
};

class PowerDriver extends GenericDriver {

  driverSpecifics() {
    return driverSpecifics;
  }

  async onInit() {
    this.ds = this.driverSpecifics();
    await super.onInit().catch(this.error);
    this.doubleCountListener = () => {
      EnergyDoubleCount.run(this.homey).catch((err) => this.error(err));
    };
    this.homey.on('everyhour_PBTH', this.doubleCountListener);
  }

  async onUninit() {
    if (this.doubleCountListener) this.homey.removeListener('everyhour_PBTH', this.doubleCountListener);
    await super.onUninit();
  }

  async onEnergyReport(report) {
    const gridW = await EnergyPollingHelper.gridPowerW(report);
    if (!Number.isFinite(gridW)) return;
    this.getDevices().forEach((device) => {
      device.currentGridPower = gridW;
    });
  }

  checkApplianceSource(settings, self = null) {
    const device = SourceConflict.countedBy(this.homey, settings, self);
    if (device) throw Error(this.homey.__('error_appliance_counted', { device }));
  }

  viewValue(id, settings, value) {
    return id === 'appliance_mode' ? this.constructor.setupMode(settings) : value;
  }

  setupValue(id, value, dev, current) {
    return id === 'appliance_mode' && current.device ? this.constructor.setupMode(current.settings) : value;
  }

  setupParsed(settings, repairing, base = {}) {
    if (settings.appliance_mode !== undefined) {
      settings.climate = settings.appliance_mode === 'climate'
        || (base.climate === true && settings.appliance_mode === this.constructor.setupMode(base));
    }
    if (settings.appliance_ready_by !== undefined) {
      const times = ApplianceWindows.parseTimes(settings.appliance_ready_by);
      if (times === null) throw Error(this.homey.__('error_ready_by', { text: settings.appliance_ready_by }));
      settings.appliance_ready_by = ApplianceWindows.formatTimes(times);
    }
  }

  static setupMode(settings = {}) {
    const mode = PowerDriver.applianceMode(settings);
    return mode === 'off' && settings.climate === true ? 'climate' : mode;
  }

  async setupProposals(dev) {
    const source = await this._setupSourceDevice(dev.settings);
    if (!source || PowerDriver.noAppliance(source)) return {};
    if ([source.class, source.virtualClass].some((c) => CLIMATE_CLASSES.includes(c))) return { appliance_mode: 'climate' };
    if (SourceConflict.countedBy(this.homey, { ...dev.settings, appliance_mode: 'forecast' })) return {};
    let timer;
    const timeout = new Promise((resolve) => {
      timer = this.homey.setTimeout(() => resolve(null), PROPOSAL_WAIT_MS);
    });
    const endDate = new Date();
    const entries = await Promise.race([EvHistory.fetchPowerLog({
      api: this.homey.app.api,
      deviceId: source.id,
      capNames: ['energy_power', 'meter_power'],
      startDate: new Date(endDate.getTime() - 14 * 24 * 60 * 60 * 1000),
      endDate,
      coarseResolutions: ['last14Days', 'last7Days'],
    }), timeout]);
    this.homey.clearTimeout(timer);
    if (!entries || !entries.length) return {};
    const timezone = this.homey.clock.getTimezone();
    const model = ApplianceModel.learnHistory(ApplianceModel.initModel(), entries, { timezone });
    if (!ApplianceModel.isProgramAppliance(model)) return {};
    const proposal = { appliance_mode: 'forecast' };
    this.log('setup proposal from history:', source.name, proposal, `${model.runs.length} runs`);
    return proposal;
  }

  static noAppliance(source) {
    const energy = source.energyObj || source.energy || {};
    return [source.class, source.virtualClass].some((c) => NO_APPLIANCE_CLASSES.includes(c))
      || energy.cumulative === true || energy.isEVCharger === true || !!energy.homeBattery || !!energy.electricCar
      || !!energy.meterPowerExportedCapability;
  }

  static applianceMode(settings = {}) {
    if (settings.source_device_type !== 'Homey device') return 'off';
    return ['forecast', 'plan'].includes(settings.appliance_mode) ? 'forecast' : 'off';
  }

  capabilitiesFor(settings = {}) {
    const caps = super.capabilitiesFor(settings);
    const mode = this.constructor.applianceMode(settings);
    if (mode !== 'off') caps.push('button.retrain', 'appliance_next_run');
    if (mode === 'forecast') caps.push('appliance_today', 'appliance_tomorrow');
    return caps;
  }

  async setupValidate(settings, caps, dev) {
    await super.setupValidate(settings, caps, dev);
    this.checkApplianceSource(settings, dev);
  }

  checkDeviceCompatibility(homeyDevice) {
    const result = super.checkDeviceCompatibility(homeyDevice);
    const hasSourceCapGroup = !!SourceCaps.matchGroup(homeyDevice.capabilities || [], this.ds.sourceCapGroups);
    if (result.found && (hasSourceCapGroup || homeyDevice.capabilities.includes('measure_power'))) {
      result.useMeasureSource = !hasSourceCapGroup;
      return result;
    }
    if (SourceCaps.hasKind(homeyDevice, 'kwh')) return { found: true, useMeasureSource: false, needsMapping: true };
    return { found: false };
  }

  getVirtualDevices(randomId, allCaps, reducedCaps) {
    return [
      {
        name: 'HOMEY_ENERGY_SMARTMETERS',
        data: {
          id: `PH_${this.ds.driverId}_HE_CUMULATIVE_${randomId}`,
        },
        settings: {
          homey_device_id: `PH_${this.ds.driverId}_HE_CUMULATIVE_${randomId}`,
          homey_device_name: `HOMEY_ENERGY_CUMULATIVE_${randomId}`,
          level: this.homey.app.manifest.version,
          homey_energy: 'totalCumulative',
          interval: 1,
          source_device_type: 'Homey Energy Smart Meters',
          tariff_update_group: 1,
        },
        capabilities: allCaps,
      },
      {
        name: 'HOMEY_ENERGY_SOLARPANELS',
        data: {
          id: `PH_${this.ds.driverId}_HE_GENERATED_${randomId}`,
        },
        settings: {
          homey_device_id: `PH_${this.ds.driverId}_HE_GENERATED_${randomId}`,
          homey_device_name: `HOMEY_ENERGY_GENERATED_${randomId}`,
          level: this.homey.app.manifest.version,
          homey_energy: 'totalGenerated',
          interval: 1,
          source_device_type: 'Homey Energy Solar Panels',
          tariff_update_group: 1,
        },
        capabilities: reducedCaps,
      },
      {
        name: 'HOMEY_ENERGY_DEVICES',
        data: {
          id: `PH_${this.ds.driverId}_HE_CONSUMED_${randomId}`,
        },
        settings: {
          homey_device_id: `PH_${this.ds.driverId}_HE_CONSUMED_${randomId}`,
          homey_device_name: `HOMEY_ENERGY_DEVICES_${randomId}`,
          level: this.homey.app.manifest.version,
          homey_energy: 'totalConsumed',
          interval: 1,
          source_device_type: 'Homey Energy Devices',
          tariff_update_group: 1,
        },
        capabilities: reducedCaps,
      },
    ];
  }

}

PowerDriver.driverSpecifics = driverSpecifics;
PowerDriver.STEPS = STEPS;

module.exports = PowerDriver;
