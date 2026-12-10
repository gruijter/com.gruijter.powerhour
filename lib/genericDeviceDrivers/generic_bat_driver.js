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

const { Driver } = require('homey');
const crypto = require('crypto');
const SourceDeviceHelper = require('../helpers/SourceDeviceHelper');
const { setTimeoutPromise, runExclusive } = require('../helpers/Util');
const PriceIntervalGroups = require('../helpers/PriceIntervalGroups');
const PairSetup = require('../helpers/PairSetup');
const PriceDrivers = require('../helpers/PriceDrivers');
const Budget = require('../Budget');
const MoneyUnit = require('../helpers/MoneyUnit');
const EnergyPollingHelper = require('../helpers/EnergyPollingHelper');

class BatDriver extends Driver {

  async onInit() {
    await super.onInit().catch(this.error);

    this.registerHourlyListener();
    this.register15mListener();
    this.registerRetryListener();
    this.registerTariffListener();

    if (this.getDevices().length > 0) await this.checkStartPolling();
  }

  async checkStartPolling() {
    await EnergyPollingHelper.startFor(this).catch((err) => this.error(err));
  }

  async onUninit() {
    this.isDestroyed = true;
    EnergyPollingHelper.stopFor(this);

    if (this.eventListenerHour) this.homey.removeListener('everyhour_PBTH', this.eventListenerHour);
    if (this.eventListener15m) this.homey.removeListener('every15m_PBTH', this.eventListener15m);
    if (this.eventListenerRetry) this.homey.removeListener('retry_PBTH', this.eventListenerRetry);
    if (this.eventListenerTariff) this.homey.removeListener('set_tariff_power_PBTH', this.eventListenerTariff);
    if (this.eventListenerPriceRemoved) this.homey.removeListener(PriceDrivers.REMOVED_EVENT, this.eventListenerPriceRemoved);
  }

  registerHourlyListener() {
    if (this.eventListenerHour) this.homey.removeListener('everyhour_PBTH', this.eventListenerHour);

    this.eventListenerHour = () => {
      (async () => {
        try {
          await this.homey.app.slotTariffs();
          await setTimeoutPromise(Math.random() * 8000, this);
          const devices = await this.getDevices();
          for (const device of devices) {
            await this.checkAndPollDevice(device);
            await setTimeoutPromise(500, this);
          }
        } catch (error) {
          this.error(error);
        }
      })().catch((err) => this.error(err));
    };
    this.homey.on('everyhour_PBTH', this.eventListenerHour);
  }

  register15mListener() {
    if (this.eventListener15m) this.homey.removeListener('every15m_PBTH', this.eventListener15m);

    this.eventListener15m = () => {
      (async () => {
        try {
          await this.homey.app.slotTariffs();
          await setTimeoutPromise(Math.random() * 8000, this);
          const devices = await this.getDevices();
          for (const device of devices) {
            if (device.priceInterval === 15) {
              await this.checkAndPollDevice(device);
              await setTimeoutPromise(500, this);
            }
          }
        } catch (error) {
          this.error(error);
        }
      })().catch((err) => this.error(err));
    };
    this.homey.on('every15m_PBTH', this.eventListener15m);
  }

  async priceSlotTick() {
    await runExclusive(`tariff|${this.id}`, async () => {
      for (const device of this.getDevices()) {
        if (typeof device.onPriceSlot === 'function') await device.onPriceSlot().catch((err) => device.error(err));
      }
    });
  }

  async checkAndPollDevice(device) {
    if (!device.initReady || device.migrating || device.restarting) return;
    const deviceName = device.getName();
    try {
      device.sourceDevice = await SourceDeviceHelper.getSourceDevice(device);
    } catch {
      this.error(`Source device ${deviceName} is missing.`);
      await device.setUnavailable(this.homey.__('source_device_missing_retry')).catch((err) => this.error(err));
      device.restartDevice(10 * 60 * 1000).catch((err) => this.error(err));
      return;
    }

    try {
      await device.poll();
      await device.setAvailable().catch((err) => this.error(err));
    } catch (error) {
      this.error(`Error polling device ${deviceName}:`, error);
    }
  }

  registerRetryListener() {
    if (this.eventListenerRetry) this.homey.removeListener('retry_PBTH', this.eventListenerRetry);

    this.eventListenerRetry = () => {
      (async () => {
        try {
          const devices = await this.getDevices();
          for (const device of devices) {
            await this.checkDeviceHealth(device);
          }
        } catch (error) {
          this.error(error);
        }
      })().catch((err) => this.error(err));
    };
    this.homey.on('retry_PBTH', this.eventListenerRetry);
  }

  async checkDeviceHealth(device) {
    if (device.migrating || device.restarting) return;

    const deviceName = device.getName();
    if (!device.initReady) {
      this.log(`${deviceName} Restarting now (Init not ready)`);
      device.restartDevice(5000 + Math.random() * 20000).catch((err) => this.error(err));
    }

    try {
      device.sourceDevice = await SourceDeviceHelper.getSourceDevice(device);
    } catch {
      this.error(`Source device ${deviceName} is missing. Restarting now.`);
      await device.setUnavailable(this.homey.__('source_device_missing_retrying')).catch((err) => this.error(err));
      device.restartDevice(10000 + Math.random() * 60000).catch((err) => this.error(err));
    }
  }

  async applyTariffFromEvent(args) {
    return runExclusive(`tariff|${this.id}`, () => this.applyTariffFromEventExclusive(args));
  }

  async applyTariffFromEventExclusive(args) {
    const eventName = 'set_tariff_power_PBTH';
    let { pricesNextHours } = args;
    let { exportPricesNextHours } = args;

    if (!pricesNextHours || !pricesNextHours[0]) {
      if (args.tariff !== undefined && args.tariff !== null) {
        pricesNextHours = [Number(args.tariff)];
        exportPricesNextHours = args.exportTariff !== undefined && args.exportTariff !== null ? [Number(args.exportTariff)] : pricesNextHours;
      } else {
        this.log('no prices next hours found');
        return;
      }
    }

    const group = args.group || 1;

    this.log(`${eventName} received from flow or price device for group ${group}. Tariff: ${pricesNextHours[0]}`);

    this.pricesNextHours = this.pricesNextHours || {};
    this.exportPricesNextHours = this.exportPricesNextHours || {};
    this.pricesNextHoursMarketLength = this.pricesNextHoursMarketLength || {};
    this.pricesNextHoursIsForecast = this.pricesNextHoursIsForecast || {};
    this.pricesStartTms = this.pricesStartTms || {};
    this.priceIntervals = this.priceIntervals || {};
    this.moneyUnits = this.moneyUnits || {};

    this.pricesNextHours[group] = pricesNextHours;
    this.exportPricesNextHours[group] = exportPricesNextHours || pricesNextHours;
    this.solarExportPricesNextHours = this.solarExportPricesNextHours || {};
    this.solarExportPricesNextHours[group] = Array.isArray(args.solarExportPricesNextHours) ? args.solarExportPricesNextHours : null;
    this.pricesNextHoursIsForecast[group] = args.pricesNextHoursIsForecast;
    this.pricesNextHoursMarketLength[group] = args.pricesNextHoursMarketLength || 1;
    this.pricesStartTms[group] = args.pricesStartTm;
    this.priceIntervals[group] = await PriceIntervalGroups.applyFor(this.homey, {
      channel: eventName,
      group,
      sourceId: args.sourceDeviceId,
      sourceName: args.sourceDeviceName,
      interval: args.priceInterval,
    });
    this.moneyUnits[group] = MoneyUnit.fromPrices(args);
    this.taxRefunds = this.taxRefunds || {};
    this.taxRefunds[group] = args.taxRefund || null;

    await setTimeoutPromise(2 * 1000, this);

    const devices = await this.getDevices();
    let deviceIndex = 0;
    for (const device of devices) {
      if (deviceIndex > 0) {
        await setTimeoutPromise(50, this);
      }
      deviceIndex += 1;
      await this.setPricesDeviceExclusive(device);
    }
  }

  registerTariffListener() {
    const eventName = 'set_tariff_power_PBTH';
    if (this.eventListenerTariff) this.homey.removeListener(eventName, this.eventListenerTariff);

    this.eventListenerTariff = (args) => {
      this.applyTariffFromEvent(args).catch((err) => this.error(err));
    };
    this.homey.on(eventName, this.eventListenerTariff);

    if (this.eventListenerPriceRemoved) this.homey.removeListener(PriceDrivers.REMOVED_EVENT, this.eventListenerPriceRemoved);
    this.eventListenerPriceRemoved = ({ commodity, group }) => {
      if (commodity !== 'power') return;
      this.onPriceSourceRemoved(group).catch((err) => this.error(err));
    };
    this.homey.on(PriceDrivers.REMOVED_EVENT, this.eventListenerPriceRemoved);
  }

  onPriceSourceRemoved(group) {
    return runExclusive(`tariff|${this.id}`, async () => {
      for (const device of this.getDevices()) {
        if (Number(device.getSettings().tariff_update_group) === Number(group)) await device.updateWarning().catch((err) => this.error(err));
      }
      if (!PriceDrivers.forgetGroup(this, 'power', group)) return;
      for (const device of this.getDevices()) {
        if (Number(device.getSettings().tariff_update_group) === Number(group)) await this.setPricesDeviceExclusive(device);
      }
    });
  }

  async setPricesDevice(device, overrideGroup) {
    return runExclusive(`tariff|${this.id}`, () => this.setPricesDeviceExclusive(device, overrideGroup));
  }

  async setPricesDeviceExclusive(device, overrideGroup) {
    const deviceName = device.getName();
    const updateGroup = overrideGroup || device.getSettings().tariff_update_group;

    if (!updateGroup || !this.pricesNextHours || !this.pricesNextHours[updateGroup]) {
      this.log('No prices available for group', updateGroup, deviceName);
      await device.updatePrices(null);
      return;
    }

    const priceInterval = this.priceIntervals[updateGroup] || 60;
    const pricesNextHours = this.pricesNextHours[updateGroup];
    const exportPricesNextHours = (this.exportPricesNextHours && this.exportPricesNextHours[updateGroup]) || pricesNextHours;
    const pricesNextHoursMarketLength = this.pricesNextHoursMarketLength[updateGroup];
    const pricesNextHoursIsForecast = this.pricesNextHoursIsForecast[updateGroup];
    const moneyUnit = this.moneyUnits ? this.moneyUnits[updateGroup] : undefined;
    const pricesStartTm = this.pricesStartTms ? this.pricesStartTms[updateGroup] : undefined;
    const solar = this.solarExportPricesNextHours && this.solarExportPricesNextHours[updateGroup];
    await device.updatePrices([...pricesNextHours], [...exportPricesNextHours], pricesNextHoursMarketLength, priceInterval, pricesNextHoursIsForecast, moneyUnit, pricesStartTm,
      solar ? [...solar] : null);
  }

  onPair(session) {
    if (this.ds.setup) PairSetup.registerPair(this, session, () => this.listUnpaired());
    else session.setHandler('list_devices', () => this.listUnpaired());
  }

  onRepair(session, device) {
    PairSetup.registerRepair(this, session, device, () => this.listUnpaired(device), this.sourceSettingIds());
  }

  async listUnpaired(own = null) {
    const keyOf = (settings) => (typeof this.sourceKey === 'function' ? this.sourceKey(settings) : settings.homey_device_id);
    const paired = new Set(this.getDevices().filter((dev) => dev !== own).map((dev) => keyOf(dev.getSettings())).filter(Boolean));
    const list = await this.onPairListDevices();
    return list.filter((dev) => !paired.has(keyOf(dev.settings || {})));
  }

  sourceSettingIds() {
    return ['homey_device_id', 'homey_device_name'];
  }

  capabilitiesFor(settings = {}) {
    let caps = [...this.ds.deviceCapabilities];
    if (!Budget.isActive(settings.distribution, settings.budget)) caps = caps.filter((cap) => !cap.includes('meter_target'));
    return caps;
  }

  async onPairListDevices() {
    try {
      let api;
      try {
        api = this.homey.app.api;
      } catch {
      }
      if (!api) throw new Error(this.homey.__('error_homey_api_not_ready'));
      this.log('listing of devices started');
      const randomId = crypto.randomBytes(3).toString('hex');
      const devices = [];

      const allDevices = await this.homey.app.api.devices.getDevices({ $timeout: 15000 }).catch((err) => this.error(err));
      if (!allDevices) return [];

      const keys = Object.keys(allDevices);
      const listed = [];

      keys.forEach((key) => {
        const homeyDevice = allDevices[key];
        const compatibility = this.checkDeviceCompatibility(homeyDevice);

        if (compatibility.found) {
          const device = {
            name: PairSetup.listName(this, homeyDevice.name, compatibility),
            data: {
              id: `PH_${this.ds.driverId}_${homeyDevice.id}_${randomId}`,
            },
            settings: this.getDeviceSettings(homeyDevice),
          };
          if (compatibility.useMeasureSource) {
            device.settings.use_measure_source = true;
          }
          device.capabilities = this.capabilitiesFor(device.settings);
          listed.push({ device, score: PairSetup.listScore(this, homeyDevice, compatibility) });
        }
      });

      devices.push(...PairSetup.sortByScore(listed));
      return devices;
    } catch (error) {
      return Promise.reject(error);
    }
  }

  checkDeviceCompatibility(homeyDevice) {
    return { found: false };
  }

  getDeviceSettings(homeyDevice) {
    return {
      homey_device_id: homeyDevice.id,
      homey_device_name: homeyDevice.name,
      level: this.homey.app.manifest.version,
      tariff_update_group: 1,
    };
  }

}

module.exports = BatDriver;
