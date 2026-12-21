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

const VOLUME_CAP = 'meter_heat_volume';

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

  wantedCapabilities() {
    const caps = super.wantedCapabilities();
    return this.getStoreValue('volumeOn') ? [...caps, VOLUME_CAP] : caps;
  }

  async updateGroupMeter() {
    if (this.lastGroupMeterReady && this.sourceCapGroup && this.sourceCapGroup.vol) {
      await this.updateVolume(this.lastGroupMeter.vol, this.sourceCapGroup.vol).catch(this.error);
    }
    return super.updateGroupMeter();
  }

  async send_volume(args) {
    if (this.getSettings().source_device_type !== 'virtual via flow') throw Error(this.homey.__('error_device_not_found'));
    await this.updateVolume(args.value, 'flow');
  }

  async updateVolume(value, from) {
    if (!Number.isFinite(value) || !this.migrated) return;
    this.volumeNow = { value, from };
    if (!this.hasCapability(VOLUME_CAP)) {
      await this.setStoreValue('volumeOn', true);
      await this.addCapability(VOLUME_CAP);
    }
    if (value !== this.getCapabilityValue(VOLUME_CAP)) await this.setCapability(VOLUME_CAP, value);
  }

  async updateMoney(reading, periods) {
    await super.updateMoney(reading, periods);
    await this.bookVolume().catch(this.error);
  }

  async bookVolume() {
    const now = this.volumeNow;
    if (!now || !this.meterMoney) return;
    const base = this.getStoreValue('volumeBase');
    if (base && base.from === now.from && base.value === now.value) return;
    await this.setStoreValue('volumeBase', now);
    if (!base || base.from !== now.from || now.value < base.value) return;
    const money = (now.value - base.value) * (Number(this.getSettings().tariff_volume) || 0);
    if (!money) return;
    const m = this.meterMoney;
    ['hour', 'day', 'month', 'year', 'contract'].filter((key) => typeof m[key] === 'number').forEach((key) => {
      m[key] += money;
    });
    await this.setCapability('meter_money_this_hour', m.hour);
    await this.setCapability('meter_money_this_day', m.day);
    await this.setCapability('meter_money_this_month', m.month);
    await this.setCapability('meter_money_this_year', m.year);
    if (typeof m.contract === 'number') await this.setCapability('meter_money_this_contract', m.contract);
  }

  shouldUpdateCurrencyOnAdd() {
    return true;
  }

  usesRealtimePower() {
    return false;
  }

}

module.exports = HeatDevice;
