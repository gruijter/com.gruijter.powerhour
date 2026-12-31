/* eslint-disable camelcase */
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

const { Device } = require('homey');
const crypto = require('crypto');
const EnergyExclude = require('../helpers/EnergyExclude');
const BatFlows = require('../flows/BatFlows');
const MeterHelpers = require('../helpers/MeterHelpers');
const ContractYear = require('../helpers/ContractYear');
const HistoryRestore = require('../helpers/HistoryRestore');
const TimeHelpers = require('../helpers/TimeHelpers');

const PriceShift = require('../helpers/PriceShift');
const Budget = require('../Budget');
const BudgetSetup = require('../helpers/BudgetSetup');
const SettingsView = require('../helpers/SettingsView');
const MigrationNotice = require('../helpers/MigrationNotice');
const DeviceMigrator = require('../DeviceMigrator');
const CapabilityOptions = require('../helpers/CapabilityOptions');
const { awaitMigration } = require('../helpers/Util');
const FixValues = require('../helpers/FixValues');
const HistoryTakeover = require('../helpers/HistoryTakeover');
const InsightsHistory = require('../helpers/InsightsHistory');
const TrainRetry = require('../helpers/TrainRetry');
const MoneyUnit = require('../helpers/MoneyUnit');
const PriceDrivers = require('../helpers/PriceDrivers');
const SourceConflict = require('../helpers/SourceConflict');
const PairSetup = require('../helpers/PairSetup');

const COUNTER_PERIODS = ['hour', 'day', 'month', 'year'];
const MAX_COUNTER_JUMPS = 10;
const COUNTER_KINDS = ['charged', 'discharged'];
const FileStore = require('../helpers/FileStore');
const MeterDeviceMixin = require('./MeterDeviceMixin');
const LoadSpread = require('../helpers/LoadSpread');
const SolarControl = require('../helpers/SolarControl');
const TaxRefundDevice = require('../helpers/TaxRefundDevice');

const PRICE_KEYS = ['pricesNextHours', 'exportPricesNextHours', 'solarExportPricesNextHours', 'pricesNextHoursMarketLength',
  'pricesNextHoursIsForecast', 'priceInterval', 'pricesStartTm'];

const MAX_METER_JUMP_KWH = 50;

class BatDevice extends Device {

  async setSettings(settings) {
    await super.setSettings(settings);
    await SettingsView.afterSet(this, settings).catch((err) => this.error(err));
  }

  async onInit() {
    this.initRunning = this.initDevice();
    return this.initRunning;
  }

  async initDevice() {
    try {
      this.restarting = false;
      this.initReady = false;
      if (!this.flows) this.flows = new BatFlows(this);

      this.destroyListeners();
      this.sessionId = crypto.randomBytes(4).toString('hex');
      this.timeZone = this.homey.clock.getTimezone();

      if (!this.migrated) {
        this.migration = this.migrate();
        await this.migration;
      }
      this.migrated = true;
      if (await MeterHelpers.sourceSwitched(this, ['sourceCaps', 'evChargerCaps'])) {
        this.shiftNextReading = true;
        this.lastMeterCharging = null;
        this.lastMeterDischarging = null;
        await this.setRegistersLive({ meterCharging: false, meterDischarging: false });
      }
      const phaseSource = this.getSettings().homey_device_id || null;
      if (this.getStoreValue('phaseSource') !== phaseSource) {
        if (this.getStoreKeys().includes('phaseSource')) await this.unsetStoreValue('phaseVotes').catch((err) => this.error(err));
        await this.setStoreValue('phaseSource', phaseSource).catch((err) => this.error(err));
      }
      await PairSetup.updatePriceInfo(this).catch((err) => this.error(err));

      await this.syncMoneyUnits({ force: this.capabilitiesRebuilt });
      this.capabilitiesRebuilt = false;
      this.currencyChanged = false;
      await this.setAvailable().catch((err) => this.error(err));

      await this.initDeviceValues();

      await this.addListeners();

      await this.poll();

      if (typeof this.driver.checkStartPolling === 'function') {
        await this.driver.checkStartPolling();
      }

      this.initReady = true;
      await TrainRetry.resume(this, 'counters', 'counterRestoreOpen', (n) => this.retryCounters(n));

      if (this.tariffGroupChanged) {
        this.tariffGroupChanged = false;
        await this.driver.setPricesDevice(this).catch((err) => this.error(err));
      }
    } catch (error) {
      this.error(error);
      this.setUnavailable(error.message).catch((err) => this.error(err));
      this.initReady = false;
    }
  }

  async onUninit() {
    this.isDestroyed = true;
    this.log(`Homey is killing ${this.getName()}`);
    this.sessionId = null;
    this.destroyListeners();
    await awaitMigration(this);
    await FileStore.close(this);
  }

  async migrate() {
    try {
      this.migrated = false;
      const budgetFix = BudgetSetup.migrate(this.getSettings(), this.driver.ds.driverId);
      if (budgetFix) await this.setSettings(budgetFix).catch((err) => this.error(err));
      const old = this.getSettings();
      if (this.driver.id === 'battery' && typeof old.precisePlanning !== 'boolean') {
        const precisePlanning = parseInt(String(old.level || '0'), 10) >= 9 && !!old.roiEnable;
        this.log(`${this.getName()}: precisePlanning ${precisePlanning}`);
        await this.setSettings({ precisePlanning }).catch((err) => this.error(err));
      }
      const renamed = {};
      [['roiMinProfit', 'minProfit'], ['roiWearCost', 'wearCost']].forEach(([from, to]) => {
        if (old[to] === undefined && old[from] !== undefined && old[from] !== null) renamed[to] = old[from];
      });
      if (this.driver.id === 'battery' && Object.keys(renamed).length) {
        this.log(`${this.getName()}: renamed settings ${JSON.stringify(renamed)}`);
        await this.setSettings(renamed).catch((err) => this.error(err));
      }
      const correctCaps = this.correctCapabilities();
      const { sessionId } = this;
      this.log(`checking device migration for ${this.getName()}`);
      this.capabilitiesRebuilt = await DeviceMigrator.migrateCapabilities(this, correctCaps, {
        shouldAbort: () => this.sessionId !== sessionId,
        unavailableMessage: this.homey.__('device_migrating'),
      });
      if (this.sessionId !== sessionId) return Promise.resolve(false);
      await DeviceMigrator.migrateClass(this).catch((err) => this.error(err));

      let version = '0.0.0';
      try {
        version = this.homey.app.manifest.version;
      } catch {
      }
      MigrationNotice.noteUpdate(this.homey, this.getSettings().level);
      const labels = { level: version };
      if (BudgetSetup.has(this.driver.ds.driverId)) labels.budget_info = BudgetSetup.summary(this.homey, this.getSettings(), this.driver.ds.driverId);
      await this.setSettings(labels).catch((err) => this.error(err));
      await SettingsView.update(this).catch((err) => this.error(err));
      return Promise.resolve(true);
    } catch (error) {
      this.error('Migration failed', error);
      return Promise.reject(error);
    }
  }

  async syncMoneyUnits({ force = false } = {}) {
    const { currency, decimals } = MoneyUnit.get(this);
    await DeviceMigrator.syncCapabilityOptions(this, CapabilityOptions.currency(this.getCapabilities(), {
      currency, decimals, defaultCurrency: '€', perUnit: 'kWh',
    }), { force });
  }

  correctCapabilities() {
    return [...this.driver.capabilitiesFor(this.getSettings()), ...TaxRefundDevice.extraCaps(this)];
  }

  onAdded() {
    this.log(`Meter added as device: ${this.getName()}`);
    this.refreshDriverWarnings();

    if (this.driver.setPricesDevice) {
      this.homey.setTimeout(() => {
        if (!this.isDestroyed) this.driver.setPricesDevice(this).catch((err) => this.error(err));
      }, 3000);
    }
  }

  onDeleted() {
    this.isDestroyed = true;
    this.isDeleted = true;
    this.destroyListeners();
    this.refreshDriverWarnings();
    FileStore.remove(this).catch(() => {});
    this.log(`Deleted as device: ${this.getName()}`);
  }

  onRenamed(name) {
    this.log(`${this.getName()} was renamed to: ${name}`);
  }

  async onSettings({ newSettings, changedKeys }) {
    if (EnergyExclude.onlyHomeyEnergy(changedKeys)) return undefined;
    LoadSpread.urgent(this);
    this.log(`${this.getName()} device settings changed by user`, newSettings);
    if (changedKeys.includes('budget')) {
      const reason = Budget.invalidReason(newSettings.distribution || this.getSettings().distribution, newSettings.budget);
      if (reason) throw Error(this.homey.__(reason));
    }
    if (['start_date', 'distribution', 'budget', 'v2x'].some((key) => changedKeys.includes(key))) this.migrated = false;
    if (changedKeys.includes('tariff_update_group')) this.tariffGroupChanged = true;
    if (changedKeys.some((key) => ['homey_device_id', 'ev_device_id'].includes(key))) this.refreshDriverWarnings();
    this.homey.setTimeout(() => {
      this.restartDevice(5000).catch((error) => this.error(error));
    }, 0);
    return Promise.resolve(true);
  }

  fixValues() {
    const kinds = [];
    const money = FixValues.moneyKind(this);
    if (money) kinds.push(money);
    const fields = this.fixMeterCaps().map(([id, cap]) => FixValues.field(this, id, this.getCapabilityValue(cap), FixValues.unitOf(this, cap), 4, `repair.fix_${id}`));
    if (fields.length) kinds.push({ id: 'meters', label: this.homey.__('repair.fix_meters'), fields });
    kinds.push(...HistoryTakeover.kinds(this));
    return { kinds };
  }

  sourceRegisters() {
    if (this.registersLive) return this.registersLive;
    const stored = this.getStoreValue('sourceMetersLive');
    if (stored && typeof stored === 'object') this.registersLive = { ...stored };
    else {
      const has = (cap) => stored !== false && typeof this.getCapabilityValue(cap) === 'number';
      this.registersLive = { meterCharging: has('meter_kwh_charging'), meterDischarging: has('meter_kwh_discharging') };
      this.setStoreValue('sourceMetersLive', this.registersLive).catch((err) => this.error(err));
    }
    return this.registersLive;
  }

  sourceMeterLive(register) {
    return !!(this.sourceCapGroup && this.sourceCapGroup[register]) && this.sourceRegisters()[register] === true;
  }

  async setRegistersLive(live) {
    this.registersLive = live;
    await this.setStoreValue('sourceMetersLive', live).catch((err) => this.error(err));
  }

  counterJumps(kind) {
    return (this.getStoreValue('counterJumps') || []).filter((j) => j.kind === kind);
  }

  async addCounterJump(kind, delta) {
    this.counterShift = { ...(this.counterShift || {}) };
    this.counterShift[kind] = (this.counterShift[kind] || 0) + delta;
    const jumps = [...(this.getStoreValue('counterJumps') || []), { kind, delta, tm: Date.now() }].slice(-MAX_COUNTER_JUMPS);
    await this.setStoreValue('counterJumps', jumps).catch((err) => this.error(err));
  }

  applyCounterShift() {
    const shift = this.counterShift;
    if (!shift) return false;
    this.counterShift = null;
    Object.values(this.counterReadings).forEach((base) => Object.keys(shift).forEach((kind) => {
      if (typeof base[kind] === 'number') base[kind] += shift[kind];
    }));
    return true;
  }

  fixMeterCaps() {
    return [['charged', 'meter_kwh_charging', 'meterCharging'], ['discharged', 'meter_kwh_discharging', 'meterDischarging']]
      .filter(([, cap, register]) => this.hasCapability(cap) && !this.sourceMeterLive(register));
  }

  async fixMoney(fixed) {
    if (!this.meterMoney) throw Error(this.homey.__('error_device_corrupt'));
    this.meterMoney = { ...this.meterMoney, ...fixed };
    for (const [id, cap] of Object.entries(FixValues.MONEY)) {
      if (fixed[id] !== undefined) await this.setCapability(cap, fixed[id]);
    }
    await this.updateAvgMoney().catch((err) => this.error(err));
    this.log(`${this.getName()} money fixed in repair`, fixed);
  }

  async applyFixValues({ kind, values } = {}) {
    if (String(kind).startsWith(HistoryTakeover.KIND)) {
      await HistoryTakeover.apply(this, kind, values);
      return;
    }
    if (kind === 'money' && this.meterMoney) {
      await this.fixMoney(FixValues.parse(this, values, Object.keys(FixValues.MONEY)));
      return;
    }
    if (kind === 'meters') {
      const caps = this.fixMeterCaps();
      const fixed = FixValues.parse(this, values, caps.map(([id]) => id));
      if (Object.values(fixed).some((v) => v < 0)) throw Error(this.homey.__('error_total_invalid'));
      for (const [id, cap] of caps) {
        if (fixed[id] !== undefined) await this.setCapability(cap, fixed[id]);
      }
      this.log(`${this.getName()} meters fixed in repair`, fixed);
      return;
    }
    throw Error(this.homey.__('error_device_corrupt'));
  }

  async initDeviceValues() {
    if (!this.available) this.setAvailable().catch((err) => this.error(err));
    this.log(`${this.getName()} Restoring device values after init`);

    const files = await FileStore.open(this, PRICE_KEYS);
    if (!this.pricesNextHoursMarketLength) this.pricesNextHoursMarketLength = files.get('pricesNextHoursMarketLength');
    if (!this.pricesNextHoursMarketLength) this.pricesNextHoursMarketLength = 99;
    if (!this.pricesNextHoursIsForecast) this.pricesNextHoursIsForecast = files.get('pricesNextHoursIsForecast');
    if (!this.pricesNextHours) this.pricesNextHours = files.get('pricesNextHours');
    if (!this.exportPricesNextHours) this.exportPricesNextHours = files.get('exportPricesNextHours');
    if (!this.exportPricesNextHours) this.exportPricesNextHours = this.pricesNextHours;
    if (this.solarExportPricesNextHours === undefined) this.solarExportPricesNextHours = files.get('solarExportPricesNextHours') || null;
    if (!this.priceInterval) this.priceInterval = files.get('priceInterval') || 60;
    if (!this.pricesStartTm) this.pricesStartTm = files.get('pricesStartTm');
    if (!this.pricesNextHours) {
      this.pricesNextHours = [0.25];
    }

    if (!this.tariffHistory) this.tariffHistory = await this.getStoreValue('tariffHistory');
    if (!this.tariffHistory) {
      this.tariffHistory = {
        previous: this.pricesNextHours ? this.pricesNextHours[0] : 0,
        previousExport: this.exportPricesNextHours ? this.exportPricesNextHours[0] : 0,
        previousTm: new Date(Date.now() - 3600000),
        current: this.pricesNextHours ? this.pricesNextHours[0] : 0,
        currentExport: this.exportPricesNextHours ? this.exportPricesNextHours[0] : 0,
        currentTm: new Date(),
      };
      await this.setStoreValue('tariffHistory', this.tariffHistory).catch((err) => this.error(err));
    }

    if (!this.newReadings) this.newReadings = [];

    const storedkWh = this.hasCapability('meter_kwh_stored') ? (this.getCapabilityValue('meter_kwh_stored') || 0) : 0;
    const capacity = this.capacityKwh() || 50;
    this.soc = (storedkWh / capacity) * 100;
    if (!this.soc) this.soc = 0;

    this.xomTargetPower = 0;

    await this.followPeriodStarts();
    this.budgets = null;

    if (!this.lastReadingHour) this.lastReadingHour = await this.getStoreValue('lastReadingHour');
    if (!this.lastReadingDay) this.lastReadingDay = await this.getStoreValue('lastReadingDay');
    if (!this.lastReadingMonth) this.lastReadingMonth = await this.getStoreValue('lastReadingMonth');
    if (!this.lastReadingYear) this.lastReadingYear = await this.getStoreValue('lastReadingYear');
    await this.updateCounterPeriods({
      newHour: false, newDay: false, newMonth: false, newYear: false,
    }).catch((err) => this.error(err));

    const meterX = this.getCapabilityValue('meter_power_hidden');
    if (typeof meterX !== 'number') {
      this.log('meter kWh is set to 0 after device pair');
      await this.setCapability('meter_power_hidden', 0);
    }

    if (!this.lastMeasure) {
      this.lastMeasure = {
        value: 0,
        measureTm: new Date(),
      };
    }

    if (!this.meterMoney) this.meterMoney = this.meterMoneyFromCapabilities('meter_power_hidden');
  }

  async initFirstReading({ ...reading }) {
    const pairInit = (!this.lastReadingHour || !this.lastReadingDay || !this.lastReadingMonth || !this.lastReadingYear);
    if (pairInit) {
      this.log(`${this.getName()} Setting values after pair init`);
      await this.setStoreValue('lastReadingHour', reading);
      this.lastReadingHour = reading;
      const dayStart = this.getSettings().homey_device_daily_reset ? await this.getReadingObject(0) : reading;
      await this.setStoreValue('lastReadingDay', dayStart);
      this.lastReadingDay = dayStart;
      await this.setStoreValue('lastReadingMonth', reading);
      this.lastReadingMonth = reading;
      await this.setStoreValue('lastReadingYear', reading);
      this.lastReadingYear = reading;
    }
    if (this.meterMoney && !this.meterMoney.meterValue) this.meterMoney.meterValue = reading.meterValue;
    if (pairInit) {
      this.homey.setTimeout(() => {
        this.restoreCounterReadings().catch((err) => this.error(err));
      }, 0);
    }
    this.firstReadingDone = true;
  }

  pricesFromNow(now = Date.now()) {
    const out = this.pricesAll(now);
    if (!Array.isArray(out.prices) || !SolarControl.available(this.homey, this.getSettings().tariff_update_group)) return out;
    const solar = Array.isArray(out.solarExportPrices) ? out.solarExportPrices : out.exportPrices;
    return { ...out, solarExportPrices: Array.isArray(solar) ? solar.map((p) => (Number.isFinite(p) ? Math.max(0, p) : p)) : solar };
  }

  pricesAll(now) {
    const out = {
      prices: this.pricesNextHours,
      exportPrices: this.exportPricesNextHours,
      solarExportPrices: this.solarExportPricesNextHours || null,
      isForecast: this.pricesNextHoursIsForecast,
      marketLength: this.pricesNextHoursMarketLength,
    };
    if (!Array.isArray(out.prices) || !out.prices.length || !Number.isFinite(this.pricesStartTm)) return out;
    const passed = PriceShift.passedSlots(this.pricesStartTm, this.priceInterval || 60, this.timeZone, now);
    if (passed <= 0) return out;
    const skip = Math.min(passed, out.prices.length - 1);
    const cut = (list) => (Array.isArray(list) ? list.slice(skip) : list);
    return {
      prices: cut(out.prices),
      exportPrices: cut(out.exportPrices),
      solarExportPrices: cut(out.solarExportPrices),
      isForecast: cut(out.isForecast),
      marketLength: typeof out.marketLength === 'number' ? Math.max(0, out.marketLength - passed) : out.marketLength,
    };
  }

  priceWarning() {
    return PriceDrivers.priceWarning(this.homey, 'power', this.getSettings().tariff_update_group);
  }

  sourceKey() {
    return typeof this.driver.sourceKey === 'function' ? this.driver.sourceKey(this.getSettings())
      : this.getSettings().homey_device_id || null;
  }

  sourceWarning() {
    return SourceConflict.warning(this);
  }

  deviceWarning() {
    return this.sourceWarning() || this.priceWarning();
  }

  async updateWarning() {
    const warning = this.deviceWarning();
    if (warning === undefined || warning === this.warningShown) return;
    this.warningShown = warning;
    if (warning) await this.setWarning(warning).catch(this.error);
    else await this.unsetWarning().catch(this.error);
  }

  refreshDriverWarnings() {
    SourceConflict.refreshAll(this.homey, this);
  }

  async updatePrices(pricesNextHours, exportPricesNextHours, pricesNextHoursMarketLength, priceInterval, pricesNextHoursIsForecast, moneyUnit, pricesStartTm,
    solarExportPricesNextHours = null) {
    try {
      await this.updateWarning();
      await PairSetup.updatePriceInfo(this).catch((err) => this.error(err));
      const files = await FileStore.open(this);
      if (!pricesNextHours || !pricesNextHours[0]) {
        this.pricesNextHours = null;
        this.exportPricesNextHours = null;
        this.solarExportPricesNextHours = null;
        this.pricesNextHoursMarketLength = 0;
        this.pricesNextHoursIsForecast = null;
        this.pricesStartTm = null;
        files.set('pricesNextHours', null);
        files.set('exportPricesNextHours', null);
        files.set('solarExportPricesNextHours', null);
        files.set('pricesNextHoursMarketLength', 0);
        files.set('pricesNextHoursIsForecast', null);
        files.set('pricesStartTm', null);
        return;
      }
      this.pricesNextHoursMarketLength = pricesNextHoursMarketLength;
      this.pricesNextHoursIsForecast = pricesNextHoursIsForecast;

      if (await MoneyUnit.take(this, moneyUnit)) {
        this.log('Currency from the price device:', moneyUnit);
        this.currencyChanged = true;
        await SettingsView.update(this).catch((err) => this.error(err));
        this.homey.setTimeout(() => {
          this.restartDevice(2000).catch(this.error);
        }, 0);
      }

      const pricesChanged = JSON.stringify(pricesNextHours) !== JSON.stringify(this.pricesNextHours) || JSON.stringify(exportPricesNextHours) !== JSON.stringify(this.exportPricesNextHours)
        || JSON.stringify(solarExportPricesNextHours) !== JSON.stringify(this.solarExportPricesNextHours || null);
      const intervalChanged = this.priceInterval !== priceInterval;
      const startTm = Number.isFinite(pricesStartTm) ? pricesStartTm : null;
      const startChanged = startTm !== (Number.isFinite(this.pricesStartTm) ? this.pricesStartTm : null);
      if (this.initReady && !pricesChanged && !intervalChanged && !startChanged) return;

      this.pricesNextHours = pricesNextHours;
      this.exportPricesNextHours = exportPricesNextHours;
      this.solarExportPricesNextHours = solarExportPricesNextHours;
      this.priceInterval = priceInterval;
      this.pricesStartTm = startTm;
      await this.applySlotTariff();
      files.set('pricesNextHours', pricesNextHours);
      files.set('exportPricesNextHours', exportPricesNextHours);
      files.set('solarExportPricesNextHours', solarExportPricesNextHours);
      files.set('pricesNextHoursMarketLength', pricesNextHoursMarketLength);
      files.set('pricesNextHoursIsForecast', pricesNextHoursIsForecast);
      files.set('priceInterval', priceInterval);
      files.set('pricesStartTm', startTm);
      if (this.initReady && this.onPricesUpdated) this.onPricesUpdated().catch((err) => this.error(err));
    } catch (error) {
      this.error(error);
    }
  }

  async applySlotTariff() {
    if (!Array.isArray(this.pricesNextHours) || !this.pricesNextHours.length) return;
    const fromNow = this.pricesFromNow();

    const activeTariff = MeterHelpers.getActiveTariff(
      this.getSettings(),
      this.currentGridPower,
      fromNow.prices[0],
      fromNow.exportPrices[0],
    );

    let crossedBoundary = true;
    if (this.tariffHistory && this.tariffHistory.currentTm) {
      const lastTm = new Date(this.tariffHistory.currentTm);
      const pInt = this.priceInterval || 60;
      const lastBoundary = MeterHelpers.startOfBlock(lastTm, pInt, this.timeZone);
      const currentBoundary = MeterHelpers.startOfBlock(new Date(), pInt, this.timeZone);
      crossedBoundary = currentBoundary > lastBoundary;
    }

    let prevPrice = fromNow.prices[0];
    let prevExportPrice = fromNow.exportPrices[0];
    let prevTime = new Date(Date.now() - 3600000);
    if (this.tariffHistory) {
      prevPrice = crossedBoundary ? this.tariffHistory.current : this.tariffHistory.previous;
      prevExportPrice = crossedBoundary ? this.tariffHistory.currentExport : this.tariffHistory.previousExport;
      prevTime = crossedBoundary ? this.tariffHistory.currentTm : this.tariffHistory.previousTm;
    }

    this.tariffHistory = {
      previous: prevPrice,
      previousExport: prevExportPrice,
      previousTm: prevTime,
      current: fromNow.prices[0],
      currentExport: fromNow.exportPrices[0],
      currentTm: new Date(),
    };
    await this.setStoreValue('tariffHistory', this.tariffHistory).catch((err) => this.error(err));

    await this.setCapability('meter_tariff', activeTariff).catch((err) => this.error(err));
  }

  async onPriceSlot() {
    if (!this.initReady || !Number.isFinite(this.pricesStartTm) || !this.tariffHistory || !this.tariffHistory.currentTm) return;
    if (!PriceShift.isNewSlot(this.tariffHistory.currentTm, this.priceInterval, this.timeZone)) return;
    await this.applySlotTariff();
  }

  async handleUpdateMeter(reading) {
    try {
      const lastMeterValue = this.getCapabilityValue('meter_power_hidden');
      if (typeof lastMeterValue === 'number') {
        const meterDelta = Math.abs(reading.meterValue - lastMeterValue);
        const rebase = this.rebaseNextReading;
        this.rebaseNextReading = false;
        if (this.shiftNextReading) {
          this.shiftNextReading = false;
          this.log(`Source switched (${lastMeterValue} -> ${reading.meterValue}), totals continue`);
          await MeterHelpers.shiftBaselines(this, reading.meterValue - lastMeterValue);
        } else if (meterDelta > MAX_METER_JUMP_KWH || rebase) {
          this.log(`Meter jump (${meterDelta.toFixed(2)} kWh${rebase ? ', source meter reset' : ''}). Resetting baselines to prevent money spikes.`);
          if (this.lastReadingHour) {
            this.lastReadingHour.meterValue = reading.meterValue;
            await this.setStoreValue('lastReadingHour', this.lastReadingHour).catch(this.error);
          }
          if (this.lastReadingDay) {
            this.lastReadingDay.meterValue = reading.meterValue;
            await this.setStoreValue('lastReadingDay', this.lastReadingDay).catch(this.error);
          }
          if (this.lastReadingMonth) {
            this.lastReadingMonth.meterValue = reading.meterValue;
            await this.setStoreValue('lastReadingMonth', this.lastReadingMonth).catch(this.error);
          }
          if (this.lastReadingYear) {
            this.lastReadingYear.meterValue = reading.meterValue;
            await this.setStoreValue('lastReadingYear', this.lastReadingYear).catch(this.error);
          }
          if (this.meterMoney) this.meterMoney.meterValue = reading.meterValue;
        }
      }

      const periods = MeterHelpers.getPeriods(
        reading,
        this.lastReadingHour,
        this.lastReadingDay,
        this.lastReadingMonth,
        this.lastReadingYear,
        this.startDay,
        this.startMonth,
      );
      await this.updateMeters(reading, periods);
      await this.updateTargets(periods).catch((err) => this.error(err));
      await this.updateMoney(reading, periods);
    } catch (error) {
      this.error(error);
    }
  }

  capacityKwh() {
    return Number(this.getSettings().batCapacity) || 0;
  }

  async updateValue(val, cap) {
    try {
      if (cap === 'chargeMode') return;
      if (cap === 'soc') {
        this.soc = val;
        const storedkWh = val * (this.capacityKwh() / 100);
        await this.setCapability('meter_kwh_stored', storedkWh).catch((err) => this.error(err));
      }
      if (cap === 'power') {
        const signedVal = this.sourcePowerInvert ? -val : val;
        await this.updateMeterFromMeasure(signedVal).catch((err) => this.error(err));
      }
      if (cap === 'chargePower') {
        await this.updateMeterFromMeasure(val).catch((err) => this.error(err));
      }
      if (cap === 'dischargePower') {
        await this.updateMeterFromMeasure(-val).catch(this.error);
      }
      if (cap === 'newMeasurePower') {
        this.lastNewMeasurePower = val;
        await this.processNewMeasurePower();
      }
      if (cap === 'chargingState') {
        this.lastChargingState = val;
        await this.processNewMeasurePower();
      }
      if (cap === 'meterCharging' || cap === 'meterDischarging') {
        const charging = cap === 'meterCharging';
        const meterCap = charging ? 'meter_kwh_charging' : 'meter_kwh_discharging';
        if (!this.sourceMeterState) this.sourceMeterState = {};
        const switched = Number.isFinite(val) && !this.sourceMeterLive(cap);
        const ownBefore = this.getCapabilityValue(meterCap);
        if (switched) {
          this.log(`${cap} delivers values: power counting stops`);
          await this.setRegistersLive({ ...this.sourceRegisters(), [cap]: true });
        }
        const prev = switched ? { value: null } : (this.sourceMeterState[cap] || { value: this.getCapabilityValue(meterCap) });
        if (switched) this.shiftNextReading = true;
        const { state, use, rebase } = MeterHelpers.cumulativeReading(prev, val, Date.now());
        this.sourceMeterState[cap] = state;
        if (!use) return;
        if (rebase) {
          this.log(`${meterCap} reset ${prev.value} -> ${val}: new base, no money`);
          this.rebaseNextReading = true;
        }
        if (charging) this.lastMeterCharging = val;
        else this.lastMeterDischarging = val;
        if (this.hasCapability(meterCap)) await this.setCapability(meterCap, val).catch((err) => this.error(err));
        if (switched && typeof ownBefore === 'number') await this.addCounterJump(charging ? 'charged' : 'discharged', val - ownBefore);
        await this.processSourceMeters();
      }
    } catch (error) {
      this.error(error);
    }
  }

  async processNewMeasurePower() {
    let val = this.lastNewMeasurePower;
    if (typeof val !== 'number') return;

    if (this.lastChargingState) {
      val = Math.abs(val);
      if (this.lastChargingState === 'discharging') {
        val = -val;
      } else if (this.lastChargingState === 'idle') {
        val = 0;
      }
    }

    await this.updateMeterFromMeasure(val).catch((err) => this.error(err));
  }

  async processSourceMeters() {
    const charging = typeof this.lastMeterCharging === 'number' ? this.lastMeterCharging : this.getCapabilityValue('meter_kwh_charging') || 0;
    const discharging = typeof this.lastMeterDischarging === 'number' ? this.lastMeterDischarging : this.getCapabilityValue('meter_kwh_discharging') || 0;

    const netMeter = discharging - charging;
    await this.updateMeter(netMeter);
  }

  async updateMeter(val) {
    try {
      if (typeof val !== 'number') return;
      if (!this.migrated || this.currencyChanged) return;

      const reading = await this.getReadingObject(val);
      if (!this.firstReadingDone || !this.lastReadingYear) await this.initFirstReading(reading);

      if (!this.newReadings) this.newReadings = [];
      this.newReadings.push(reading);

      if (this.processingReadings) return;
      this.processingReadings = true;
      try {
        while (this.newReadings.length > 0) {
          const newReading = this.newReadings.shift();
          await this.handleUpdateMeter(newReading);
        }
      } finally {
        this.processingReadings = false;
      }
    } catch (error) {
      this.error(error);
    }
  }

  async updateMeterFromMeasure(val) {
    if (!this.migrated) return;
    const measureTm = new Date();
    const value = val;
    if (typeof value !== 'number') return;
    const deltaTm = measureTm - new Date(this.lastMeasure.measureTm);

    const lastMeterValue = this.getCapabilityValue('meter_power_hidden');
    let lastChargingMeterValue = this.getCapabilityValue('meter_kwh_charging');
    let lastDischargingMeterValue = this.getCapabilityValue('meter_kwh_discharging');

    if (typeof lastMeterValue !== 'number') {
      this.error('lastMeterValue is NaN, WTF');
      return;
    }
    if (typeof deltaTm !== 'number' || deltaTm === 0) {
      this.error('deltaTm is NaN, WTF');
      return;
    }

    const deltaMeter = (this.lastMeasure.value * deltaTm) / 3600000000;
    const meter = this.measureAddsToMeter ? lastMeterValue + deltaMeter : lastMeterValue - deltaMeter;

    const register = deltaMeter < 0 ? 'meterDischarging' : 'meterCharging';
    if (!this.sourceMeterLive(register)) {
      if (deltaMeter < 0) {
        if (this.hasCapability('meter_kwh_discharging')) {
          lastDischargingMeterValue = (lastDischargingMeterValue || 0) - deltaMeter;
          await this.setCapability('meter_kwh_discharging', lastDischargingMeterValue).catch((err) => this.error(err));
        }
      } else if (this.hasCapability('meter_kwh_charging')) {
        lastChargingMeterValue = (lastChargingMeterValue || 0) + deltaMeter;
        await this.setCapability('meter_kwh_charging', lastChargingMeterValue).catch((err) => this.error(err));
      }
      if (this.sourceMeterLive('meterCharging') || this.sourceMeterLive('meterDischarging')) await this.processSourceMeters();
      else await this.updateMeter(meter);
    }

    await this.setCapability('measure_watt_avg', value).catch((err) => this.error(err));
    this.lastMeasure = {
      value,
      measureTm,
    };
  }

  async counterAt(api, cap, ms, cache = new Map()) {
    const ownNow = this.getCapabilityValue(cap);
    if (typeof ownNow !== 'number') return null;
    const register = cap === 'meter_kwh_charging' ? 'meterCharging' : 'meterDischarging';
    const srcCap = this.sourceMeterLive(register) && this.sourceCapGroup[register];
    const jumped = this.counterJumps(cap === 'meter_kwh_charging' ? 'charged' : 'discharged')
      .reduce((sum, j) => (j.tm > ms ? sum + Math.max(0, j.delta) : sum), 0);
    const srcId = this.getSettings().homey_device_id;
    let srcNow = null;
    if (srcCap && srcId) {
      if (!cache.has('source')) cache.set('source', await api.devices.getDevice({ id: srcId }).catch(() => null));
      const src = cache.get('source');
      srcNow = src && src.capabilitiesObj && src.capabilitiesObj[srcCap] ? src.capabilitiesObj[srcCap].value : null;
    }
    const tries = [
      typeof srcNow === 'number' ? [srcId, srcCap, srcNow, false] : null,
      [this.getId(), cap, ownNow, false],
      typeof srcNow === 'number' ? [srcId, srcCap, srcNow, true] : null,
      [this.getId(), cap, ownNow, true],
    ].filter(Boolean);
    for (const [id, c, nowValue, orFirst] of tries) {
      const grown = await ContractYear.growthSince(api, id, [c], ms, { nowValue, orFirst, cache }).catch(() => null);
      if (typeof grown === 'number') return ownNow - (id === srcId ? grown : Math.max(0, grown - jumped));
    }
    return null;
  }

  async updateCounterPeriods(periods) {
    if (!this.hasCapability('meter_kwh_this_day.charged')) return;
    const now = { charged: this.getCapabilityValue('meter_kwh_charging'), discharged: this.getCapabilityValue('meter_kwh_discharging') };
    if (!this.counterReadings) this.counterReadings = this.getStoreValue('counterReadings') || {};
    if (!this.counterValues) this.counterValues = {};
    let changed = this.applyCounterShift();
    for (const period of COUNTER_PERIODS) {
      if (!this.counterReadings[period]) {
        this.counterReadings[period] = {};
        this.restoreCounterReadings().catch((err) => this.error(err));
      }
      const base = this.counterReadings[period];
      const isNew = periods[`new${period[0].toUpperCase()}${period.slice(1)}`];
      for (const kind of ['charged', 'discharged']) {
        if (typeof now[kind] !== 'number') continue;
        const key = `${period}.${kind}`;
        if (typeof base[kind] !== 'number') {
          base[kind] = now[kind];
          changed = true;
        }
        if (now[kind] < base[kind]) {
          base[kind] = now[kind] - (this.counterValues[key] || 0);
          changed = true;
        }
        const val = Math.round((now[kind] - base[kind]) * 10000) / 10000;
        this.counterValues[key] = val;
        if (isNew && period !== 'hour' && this.hasCapability(`meter_kwh_last_${period}.${kind}`)) {
          await this.setCapability(`meter_kwh_last_${period}.${kind}`, val).catch((err) => this.error(err));
        }
        if (this.hasCapability(`meter_kwh_this_${period}.${kind}`)) {
          await this.setCapability(`meter_kwh_this_${period}.${kind}`, isNew ? 0 : val).catch((err) => this.error(err));
        }
      }
      if (isNew) {
        this.counterReadings[period] = { ...now };
        COUNTER_KINDS.forEach((kind) => {
          this.counterValues[`${period}.${kind}`] = 0;
        });
        changed = true;
      }
    }
    if (changed) await this.setStoreValue('counterReadings', this.counterReadings);
    if (COUNTER_PERIODS.some((p) => periods[`new${p[0].toUpperCase()}${p.slice(1)}`])) await TrainRetry.rolled(this, 'counters', 'counterRestoreOpen', periods);
  }

  async onPeriodsRebased() {
    await this.restoreCounterReadings(['month', 'year']);
    await ContractYear.serial(() => this.restoreLastCounters(['month', 'year'])).catch((err) => this.error(err));
  }

  async restoreLastCounters(periods) {
    let api = null;
    try {
      api = this.homey.app.api;
    } catch {
      return;
    }
    if (!api) return;
    const starts = HistoryRestore.periodStarts(TimeHelpers.toLocalDate(new Date(), this.timeZone), this.startDay, this.startMonth, this.timeZone);
    const cache = new Map();
    for (const period of periods) {
      const [prevMs, ms] = starts[period];
      for (const [kind, cap] of [['charged', 'meter_kwh_charging'], ['discharged', 'meter_kwh_discharging']]) {
        const last = `meter_kwh_last_${period}.${kind}`;
        if (!this.hasCapability(last)) continue;
        const atStart = await this.counterAt(api, cap, ms, cache).catch(() => null);
        const atPrev = typeof atStart === 'number' ? await this.counterAt(api, cap, prevMs, cache).catch(() => null) : null;
        if (typeof atPrev === 'number') await this.setCapability(last, Math.round((atStart - atPrev) * 10000) / 10000).catch((err) => this.error(err));
      }
    }
  }

  async retryCounters(attempt) {
    const open = this.getStoreValue('counterRestoreOpen') || [];
    if (open.length) await this.restoreCounterReadings(open, attempt);
  }

  async planCounterRetry({ failed, missing }, periods, attempt) {
    if (this.isDestroyed) return;
    const open = this.getStoreValue('counterRestoreOpen') || [];
    if (!failed) {
      const left = open.filter((p) => !periods.includes(p));
      if (left.length) await this.setStoreValue('counterRestoreOpen', left);
      else if (open.length) await TrainRetry.close(this, 'counters', 'counterRestoreOpen');
      return;
    }
    if (!attempt) await TrainRetry.restart(this, 'counters');
    const run = (n) => this.retryCounters(n);
    const all = COUNTER_PERIODS.filter((p) => open.includes(p) || (!attempt && periods.includes(p)));
    if (all.length && TrainRetry.schedule(this, 'counters', attempt, run)) {
      await this.setStoreValue('counterRestoreOpen', all);
      return;
    }
    const left = all.filter((p) => missing.includes(p) || !periods.includes(p));
    if (left.length && await TrainRetry.daily(this, 'counters', run)) await this.setStoreValue('counterRestoreOpen', left);
    else await TrainRetry.close(this, 'counters', 'counterRestoreOpen');
  }

  async restoreCounterReadings(periods = COUNTER_PERIODS, attempt = 0) {
    if (!this.hasCapability('meter_kwh_this_day.charged')) return undefined;
    if (this.counterRestore) {
      const running = this.counterRestore;
      if (periods.every((p) => this.counterRestorePeriods.includes(p))) return running;
      await running.catch(() => {});
      return this.isDestroyed ? undefined : this.restoreCounterReadings(periods, attempt);
    }
    this.counterRestorePeriods = periods;
    this.counterRestore = (async () => {
      const result = await ContractYear.serial(() => this.restoreCounterReadingsNow(periods)).catch((err) => {
        this.error(err);
        return { failed: true, missing: periods };
      });
      await this.planCounterRetry(result, periods, attempt);
      await this.updateCounterPeriods({
        newHour: false, newDay: false, newMonth: false, newYear: false,
      });
    })().finally(() => {
      this.counterRestore = null;
    });
    return this.counterRestore;
  }

  async restoreCounterReadingsNow(periods) {
    let api = null;
    try {
      api = this.homey.app.api;
    } catch {
    }
    if (!api) return { failed: true, missing: periods };
    api = InsightsHistory.tracked(api);
    const nowLocal = TimeHelpers.toLocalDate(new Date(), this.timeZone);
    const starts = MeterHelpers.periodStarts(nowLocal, this.startDay, this.startMonth);
    const ms = {
      hour: Math.floor(Date.now() / 3600000) * 3600000,
      day: ContractYear.localStartMs(new Date(nowLocal.getFullYear(), nowLocal.getMonth(), nowLocal.getDate()), this.timeZone),
      month: ContractYear.localStartMs(starts.month, this.timeZone),
      year: ContractYear.localStartMs(starts.year, this.timeZone),
    };
    const counters = [['charged', 'meter_kwh_charging'], ['discharged', 'meter_kwh_discharging']]
      .filter(([, cap]) => typeof this.getCapabilityValue(cap) === 'number');
    if (!this.counterReadings) this.counterReadings = { ...(this.getStoreValue('counterReadings') || {}) };
    const rolled = this.watchPeriodRolls();
    if (!this.counterValues) this.counterValues = {};
    const cache = new Map();
    const missing = [];
    for (const period of periods) {
      const reading = {};
      for (const [kind, cap] of counters) {
        const v = await this.counterAt(api, cap, ms[period], cache).catch(() => null);
        if (typeof v === 'number') reading[kind] = v;
      }
      if (rolled(period)) continue;
      const existing = this.counterReadings[period] || {};
      const complete = Object.keys(reading).length === counters.length;
      if (!complete) missing.push(period);
      if (!Object.keys(reading).length || (!complete && Object.keys(existing).length)) continue;
      this.counterReadings[period] = { ...existing, ...reading };
      COUNTER_KINDS.forEach((kind) => delete this.counterValues[`${period}.${kind}`]);
    }
    await this.setStoreValue('counterReadings', this.counterReadings);
    this.log(`${this.getName()}: counters at the period starts`, this.counterReadings);
    return { failed: api.failed > 0, missing };
  }

  async updateMeters({ ...reading }, { ...periods }) {
    this.notePeriodRolls(periods);
    await this.setCapability('meter_power_hidden', reading.meterValue).catch((err) => this.error(err));
    await this.updatePeriodMeters(reading, periods);
    await this.updateCounterPeriods(periods).catch((err) => this.error(err));
    let lastReadingHour = { ...this.lastReadingHour };
    let lastReadingDay = { ...this.lastReadingDay };
    let lastReadingMonth = { ...this.lastReadingMonth };
    let lastReadingYear = { ...this.lastReadingYear };
    if (periods.newHour) {
      lastReadingHour = reading;
      await this.setStoreValue('lastReadingHour', reading);
    }
    if (periods.newDay) {
      this.endedDayStartTm = lastReadingDay.meterTm;
      lastReadingDay = reading;
      await this.setStoreValue('lastReadingDay', reading);
    }
    if (periods.newMonth) {
      lastReadingMonth = reading;
      await this.setStoreValue('lastReadingMonth', reading);
    }
    if (periods.newYear) {
      lastReadingYear = reading;
      await this.setStoreValue('lastReadingYear', reading);
    }
    if (periods.newHour) this.lastReadingHour = lastReadingHour;
    if (periods.newDay) this.lastReadingDay = lastReadingDay;
    if (periods.newMonth) this.lastReadingMonth = lastReadingMonth;
    if (periods.newYear) this.lastReadingYear = lastReadingYear;
  }

  async updatePeriodMeters(reading, periods) {
    const cmap = this.ds && this.ds.cmap;
    if (!cmap || !cmap.this_day) return;
    const since = (base) => (base && typeof base.meterValue === 'number' ? Math.max(0, reading.meterValue - base.meterValue) : 0);
    const round = (v) => Math.round(v * 10000) / 10000;
    const parts = [
      ['hour', this.lastReadingHour, periods.newHour],
      ['day', this.lastReadingDay, periods.newDay],
      ['month', this.lastReadingMonth, periods.newMonth],
      ['year', this.lastReadingYear, periods.newYear],
    ];
    for (const [name, base, rolled] of parts) {
      if (rolled) {
        await this.setCapability(cmap[`last_${name}`], round(since(base))).catch((err) => this.error(err));
        await this.setCapability(cmap[`this_${name}`], 0).catch((err) => this.error(err));
      } else {
        await this.setCapability(cmap[`this_${name}`], round(since(base))).catch((err) => this.error(err));
      }
    }
  }

  async updateMoney({ ...reading }, { ...periods }) {
    const { prices, exportPrices } = this.pricesFromNow();
    const purchaseTariff = (prices && prices[0] !== undefined) ? prices[0] : (this.getCapabilityValue('meter_tariff') || 0);
    const exportTariff = (exportPrices && exportPrices[0] !== undefined) ? exportPrices[0] : purchaseTariff;

    const priceInterval = this.priceInterval || 60;
    const lastReadingTm = this.lastMoneyReadingTm || new Date(new Date(reading.meterTm).getTime() - 1000);
    const { tariff, exportTariff: expTariff } = MeterHelpers.getPeriodTariff(
      this.tariffHistory,
      priceInterval,
      reading.meterTm,
      lastReadingTm,
      { tariff: purchaseTariff, exportTariff },
      this.timeZone,
    );
    this.lastMoneyReadingTm = reading.meterTm;

    const activeTariff = MeterHelpers.getActiveTariff(
      this.getSettings(),
      this.currentGridPower,
      tariff,
      expTariff,
    );

    const nowTariff = MeterHelpers.getActiveTariff(this.getSettings(), this.currentGridPower, purchaseTariff, exportTariff);
    if (nowTariff !== this.getCapabilityValue('meter_tariff')) await this.setCapability('meter_tariff', nowTariff).catch((err) => this.error(err));

    const meterMoney = TaxRefundDevice.subtractMoney(MeterHelpers.calculateMoney(this.meterMoney, reading, activeTariff), TaxRefundDevice.takePending(this));

    await this.rollMoneyPeriods(meterMoney, periods);

    await this.setCapability('meter_money_this_hour', meterMoney.hour);
    await this.setCapability('meter_money_this_day', meterMoney.day);
    await this.setCapability('meter_money_this_month', meterMoney.month);
    await this.setCapability('meter_money_this_year', meterMoney.year);
    this.meterMoney = meterMoney;
    await this.updateAvgMoney();
    if (periods.newDay && typeof this.onDayEnded === 'function') await this.onDayEnded().catch((err) => this.error(err));
  }

  async updateTargets({ ...periods }) {
    const cmap = this.ds && this.ds.cmap;
    const { distribution, budget } = this.getSettings();
    if (!cmap || !cmap.this_year || !Budget.isActive(distribution, budget)) return;
    if (periods.newDay || !this.budgets) {
      this.budgets = Budget.getBudgetsToDate({
        distribution, budget, timeZone: this.timeZone, startDay: this.startDay, startMonth: this.startMonth,
      });
    }
    if (this.budgets && this.budgets.yearToDate) {
      await this.setCapability('meter_target_year_to_date', 100 * (this.getCapabilityValue(cmap.this_year) / this.budgets.yearToDate));
    }
    if (this.budgets && this.budgets.monthToDate) {
      await this.setCapability('meter_target_month_to_date', 100 * (this.getCapabilityValue(cmap.this_month) / this.budgets.monthToDate));
    }
  }

  async updateAvgMoney() {
    const cmap = this.ds && this.ds.cmap;
    if (!cmap || !cmap.this_month) return;
    const kwhMonth = this.getCapabilityValue(cmap.this_month);
    const kwhYear = this.getCapabilityValue(cmap.this_year);
    if (kwhMonth) await this.setCapability('meter_money_this_month_avg', this.meterMoney.month / kwhMonth);
    if (kwhYear) await this.setCapability('meter_money_this_year_avg', this.meterMoney.year / kwhYear);
  }

}

Object.assign(BatDevice.prototype, MeterDeviceMixin);
BatDevice.MAX_METER_JUMP_KWH = MAX_METER_JUMP_KWH;

module.exports = BatDevice;
