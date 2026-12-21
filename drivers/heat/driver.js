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
const SourceCaps = require('../../lib/helpers/SourceCaps');

const MARKUP_IDS = ['markup_month', 'markup_day', 'markup_hour'];
const KWH_PER_UNIT = { kWh: 1, MWh: 1000, GJ: 1000 / 3.6 };
const HEAT_HINT = /heat|warmte|varme|värme|wärme|chaleur|calor|ciep|тепл|난방|تدفئة/i;

const STEPS = [
  { id: 'meter', ids: ['homey_device_daily_reset'], roles: true },
  {
    id: 'price',
    title: 'step_tariff',
    ids: ['source_unit', 'tariff', 'tariff_volume', 'currency', 'start_date'],
    repairOnlyIds: ['tariff_volume', 'start_date'],
    plan: true,
  },
  {
    id: 'fixed', ids: MARKUP_IDS, repairOnly: true, plan: true,
  },
  { id: 'year', ids: [], repairOnly: true },
  { id: 'advanced', ids: ['decimals_meter'], repairOnly: true },
];

const driverSpecifics = {
  driverId: 'heat',
  sourceCapGroups: [],
  deviceCapabilities: ['meter_kwh_last_hour', 'meter_kwh_this_hour', 'meter_kwh_last_day', 'meter_kwh_this_day',
    'meter_kwh_last_month', 'meter_kwh_this_month', 'meter_kwh_last_year', 'meter_kwh_this_year',
    'meter_kwh_last_contract', 'meter_kwh_this_contract',
    'meter_target_month_to_date', 'meter_target_year_to_date',
    'meter_money_last_hour', 'meter_money_this_hour', 'meter_money_last_day', 'meter_money_this_day',
    'meter_money_last_month', 'meter_money_this_month', 'meter_money_last_year', 'meter_money_this_year',
    'meter_money_last_contract', 'meter_money_this_contract',
    'meter_money_this_month_avg', 'meter_money_this_year_avg',
    'meter_tariff', 'meter_heat', 'measure_watt_avg',
    'measure_watt_min.day', 'measure_watt_max.day',
    'measure_watt_min.month', 'measure_watt_max.month',
    'measure_watt_min.year', 'measure_watt_max.year'],
  setup: {
    settings: STEPS.flatMap((st) => st.ids),
    steps: STEPS,
    roles: [{ key: 'p1', kind: 'heatMeter', label: 'meter' }, {
      key: 'vol', kind: 'm3', label: 'volume', optional: true,
    }],
    prices: 'heat',
  },
};

class HeatDriver extends GenericDriver {

  async onInit() {
    this.ds = driverSpecifics;
    await super.onInit().catch(this.error);
  }

  static kwhPerUnit(unit) {
    return KWH_PER_UNIT[unit] || 1;
  }

  checkDeviceCompatibility(homeyDevice) {
    if (SourceCaps.hasKind(homeyDevice, 'heat')) return { found: true, useMeasureSource: false };
    const objs = homeyDevice.capabilitiesObj || {};
    const hinted = HEAT_HINT.test(homeyDevice.driverId || '')
      || SourceCaps.capsOfKind(homeyDevice, 'kwh').some((id) => HEAT_HINT.test(`${id} ${(objs[id] && objs[id].title) || ''}`));
    if (hinted) return { found: true, useMeasureSource: false, needsMapping: true };
    return { found: false };
  }

  autoSourceCapGroup(sourceDevice) {
    const [heat] = SourceCaps.capsOfKind(sourceDevice, 'heat');
    const [vol] = SourceCaps.capsOfKind(sourceDevice, 'm3');
    return heat || vol ? {
      p1: heat || null, p2: null, n1: null, n2: null, vol: vol || null,
    } : null;
  }

  sourceCapGroupFor(sourceDevice, stored) {
    const group = super.sourceCapGroupFor(sourceDevice, stored);
    return group && group.p1 ? group : null;
  }

  getDeviceSettings(homeyDevice) {
    return { ...super.getDeviceSettings(homeyDevice), tariff_update_group: 0 };
  }

  async setupProposals(dev) {
    const source = await this._setupSourceDevice(dev.settings);
    const cap = source && (this.autoSourceCapGroup(source) || {}).p1;
    const units = cap && source.capabilitiesObj[cap] && source.capabilitiesObj[cap].units;
    return KWH_PER_UNIT[units] ? { source_unit: units } : {};
  }

  setupParsed(settings) {
    settings.tariff_update_group = 0;
  }

  async setupInfo(setting) {
    if (setting.id === 'tariff') return this.homey.__('repair.setup_heat_tariff_info');
    return null;
  }

}

module.exports = HeatDriver;
