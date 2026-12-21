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

const GenericDevice = require('../../lib/genericDeviceDrivers/generic_sum_device');

const deviceSpecifics = {
  cmap: {
    this_hour: 'meter_kwh_this_hour',
    last_hour: 'meter_kwh_last_hour',
    this_day: 'meter_kwh_this_day',
    last_day: 'meter_kwh_last_day',
    this_month: 'meter_kwh_this_month',
    last_month: 'meter_kwh_last_month',
    this_year: 'meter_kwh_this_year',
    last_year: 'meter_kwh_last_year',
    this_contract: 'meter_kwh_this_contract',
    last_contract: 'meter_kwh_last_contract',
    meter_source: 'meter_heat',
    measure_source: 'measure_watt_avg',
    minMaxPrefix: 'measure_watt',
  },
};

class HeatDevice extends GenericDevice {

  async onInit() {
    this.ds = deviceSpecifics;
    await super.onInit().catch(this.error);
  }

  async onSettings(event) {
    if (event.changedKeys.includes('source_unit')) this.shiftNextReading = true;
    return super.onSettings(event);
  }

  kwhPerUnit() {
    return this.driver.constructor.kwhPerUnit(this.getSettings().source_unit);
  }

  tariffUnit() {
    return this.getSettings().source_unit || 'kWh';
  }

  fixedTariff() {
    const { tariff } = this.settings;
    return typeof tariff === 'number' ? tariff / this.kwhPerUnit() : tariff;
  }

  async updateMeter(val, opts = {}) {
    return super.updateMeter(!opts.selfPoll && typeof val === 'number' ? val * this.kwhPerUnit() : val, opts);
  }

  async sourceMeterAt(api, oldestMs, cache) {
    const at = await super.sourceMeterAt(api, oldestMs, cache);
    const ownNow = this.getCapabilityValue(this.ds.cmap.meter_source);
    if (!at) return at;
    const k = this.kwhPerUnit();
    return async (ms) => {
      const v = await at(ms);
      return typeof v === 'number' ? ownNow - (ownNow - v) * k : v;
    };
  }

  shouldUpdateCurrencyOnAdd() {
    return true;
  }

  usesRealtimePower() {
    return false;
  }

}

module.exports = HeatDevice;
