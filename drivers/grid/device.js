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

const EnergyExclude = require('../../lib/helpers/EnergyExclude');
const GenericDevice = require('../../lib/genericDeviceDrivers/generic_sum_device');
const LoadForecastStrategy = require('../../lib/strategies/LoadForecastStrategy');
const GridFlows = require('../../lib/flows/GridFlows');
const { getGridForecastChart, getGridWeeklyChart } = require('../../lib/charts/GridChart');
const MeterHelpers = require('../../lib/helpers/MeterHelpers');
const GridConnection = require('../../lib/helpers/GridConnection');
const SetupNotice = require('../../lib/helpers/SetupNotice');
const FuseGuard = require('../../lib/strategies/FuseGuard');
const FuseLog = require('../../lib/strategies/FuseLog');
const DeviceMigrator = require('../../lib/DeviceMigrator');
const ChartImages = require('../../lib/helpers/ChartImages');
const { setTimeoutPromise } = require('../../lib/helpers/Util');
const { fetchYesterdayAndToday, convertCumulativeToPower, mergeStoredHistory } = require('../../lib/helpers/HistoryLookup');
const { combineComponentsToHomePower } = require('../../lib/helpers/HomePowerReconstruction');
const InsightsHistory = require('../../lib/helpers/InsightsHistory');
const TrainRetry = require('../../lib/helpers/TrainRetry');
const ContractYear = require('../../lib/helpers/ContractYear');
const HistoryRestore = require('../../lib/helpers/HistoryRestore');
const NegativeHome = require('../../lib/helpers/NegativeHome');

const SPLIT_PERIODS = ['hour', 'day', 'month', 'year', 'contract'];
const kwhRatio = (now, from, to) => {
  if (![now, from, to].every(Number.isFinite) || now === from) return 1;
  const r = (now - to) / (now - from);
  return Number.isFinite(r) && r >= 0 ? r : 1;
};
const SPLIT_FIELDS = [['importValue', 'imported'], ['exportValue', 'exported'], ['homeValue', 'home']];
const FileStore = require('../../lib/helpers/FileStore');
const GridDayLog = require('../../lib/helpers/GridDayLog');
const FlowPairs = require('../../lib/helpers/FlowPairs');
const TimeHelpers = require('../../lib/helpers/TimeHelpers');
const LoadSpread = require('../../lib/helpers/LoadSpread');
const PeakTariff = require('../../lib/strategies/PeakTariff');
const PendingSetup = require('../../lib/helpers/PendingSetup');
const TaxRefundDevice = require('../../lib/helpers/TaxRefundDevice');

const PHASE_CAPS = ['measure_power.l1', 'measure_power.l2', 'measure_power.l3'];
const PHASE_HISTORY_MS = 90 * 1000;
const PHASE_CHECK_MS = 60 * 60 * 1000;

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
    meter_source: 'meter_power_hidden.grid',
    measure_source: 'measure_watt_grid',
    minMaxPrefix: 'measure_watt',
  },
};

class GridDevice extends GenericDevice {
  async onInit() {
    this.startupTime = Date.now();
    this.ds = deviceSpecifics;
    this.flows = new GridFlows(this);

    const files = await FileStore.open(this, ['powerHistory', 'netForecastHistory', 'forecastErrors']);
    let history = files.get('powerHistory');
    if (!Array.isArray(history)) history = [];
    const ceilingW = this.getHomePowerCeilingW();
    const storedHistory = history
      .map((e) => {
        const time = e.time || (e.t ? new Date(e.t).getTime() : Date.now());
        let power = 0;
        if (typeof e.power === 'number') power = e.power;
        else if (typeof e.v === 'number') power = e.v;
        else if (typeof e.y === 'number') power = e.y;
        return { time, power, grid: typeof e.grid === 'number' ? e.grid : null };
      })
      .filter((e) => e.power >= 0 && e.power <= ceilingW);
    this.powerHistory = mergeStoredHistory(storedHistory, this.powerHistory, 2880);

    const netForecastHistory = files.get('netForecastHistory');
    this.netForecastHistory = mergeStoredHistory(netForecastHistory, this.netForecastHistory, 200);

    await ChartImages.registerChartImages(this, this.driver.ds.chartImages);

    const book = await this.restoreBookkeeping();
    this.directionalMeter = book.directionalMeter || { importValue: null, exportValue: null };
    this.lastDirectionalSnapshot = book.lastDirectionalSnapshot;
    this.directionalPseudoState = book.directionalPseudoState;
    this.directionalBlockState = book.directionalBlockState;

    this.lastDirectionalReadingHour = book.lastDirectionalReadingHour;
    this.lastDirectionalReadingDay = book.lastDirectionalReadingDay;
    this.lastDirectionalReadingMonth = book.lastDirectionalReadingMonth;
    this.lastDirectionalReadingYear = book.lastDirectionalReadingYear;
    this.lastDirectionalReadingContract = book.lastDirectionalReadingContract;
    this.splitMoney = book.splitMoney;
    this.taxCorrection = book.taxCorrection || null;

    this.peakLoad = book.peakLoad;
    this.lastPeakLoadReading = book.lastPeakLoadReading;
    this.peakExceededSlot = await this.getStoreValue('peakExceededSlot');
    this.peakHistory = book.peakHistory;
    this.meterPowerHome = book.meterPowerHome || 0;
    this.peakConfig = PeakTariff.configFromSettings(this.getSettings());

    const boundSourceId = await this.getStoreValue('directionalSourceId');
    const sourceId = this.getSettings().homey_device_id;
    if (boundSourceId && boundSourceId !== sourceId) {
      this.log(`Source device changed (${boundSourceId} -> ${sourceId}) - re-anchoring import/export and peak-load state`);
      await this.reanchorExtraBaselines();
    }
    if (boundSourceId !== sourceId) await this.setStoreValue('directionalSourceId', sourceId).catch(this.error);

    await super.onInit().catch(this.error);

    const sessionIdAfterSuper = this.sessionId;

    if (!(await this.getStoreValue('directionalSchemeMigrated'))) {
      const s = this.getSettings();
      if (typeof s.enableDirectionalNetting === 'boolean') {
        const migrated = s.enableDirectionalNetting ? 'perDirection' : 'continuousNet';
        if (s.directionalNettingScheme !== migrated) {
          await this.setSettings({ directionalNettingScheme: migrated }).catch(this.error);
        }
      }
      await this.setStoreValue('directionalSchemeMigrated', true).catch(this.error);
    }
    if (this.getSettings().directionalNettingScheme === 'off') {
      await this.setSettings({ directionalNettingScheme: 'continuousNet' }).catch(this.error);
    }

    for (const cap of ['meter_money_this_hour_directional', 'meter_money_this_day_directional',
      'meter_money_this_month_directional', 'meter_money_this_year_directional']) {
      if (this.hasCapability(cap)) {
        this.log(`Removing obsolete capability ${cap} from device ${this.getName()}`);
        await this.removeCapability(cap).catch(this.error);
        await setTimeoutPromise(2 * 1000, this);
      }
    }

    await this.updatePeakLoadCapabilityTitles().catch(this.error);

    this.timeZone = this.homey.clock.getTimezone();
    this.negativeHome = new NegativeHome(this.getStoreValue('negativeHome'), this.timeZone);
    await this.applyPeakSettingsChange().catch(this.error);
    await this.seedPeakHistory().catch(this.error);
    const storedProfile = await this.getStoreValue('weeklyProfile');
    this.weeklyProfile = storedProfile || LoadForecastStrategy.initializeProfile();
    this.lastAutoRetrainLoad = await this.getStoreValue('lastAutoRetrainLoad') || 0;
    this.retrainingLoad = false;
    this.forecastErrors = (await FileStore.open(this)).get('forecastErrors') || [];
    this.plannedLoads = await this.getStoreValue('plannedLoads') || [];
    await this.updateForecastAccuracyStatus().catch(this.error);
    FuseLog.rollDay(this.fuseLogState(), Date.now(), () => TimeHelpers.nextLocalTime('00:00', this.timeZone, Date.now()));
    await this.saveFuseLog().catch(this.error);

    this.retrainLoadListener = this.registerCapabilityListener('button.retrain_load', async () => {
      LoadSpread.urgent(this);
      await this.retrainLoadModel(true);
      return true;
    });

    if (this.sessionId !== sessionIdAfterSuper) return;
    await GridDayLog.start(this);
    await FlowPairs.start(this);
    this.startForecastLoop().catch(this.error);
    if (this.initLearningTimeout) this.homey.clearTimeout(this.initLearningTimeout);
    const finishInit = async () => {
      await this.populatePowerHistory();
      await this.updateForecastDisplay().catch(this.error);
      if (!storedProfile) {
        await this.attemptInitialBackfill();
      }
      this.startLearningLoop().catch(this.error);
      this.initLearningTimeout = null;
    };
    this.initLearningTimeout = this.homey.setTimeout(() => {
      finishInit().catch(this.error);
    }, 15000);
  }

  async attemptInitialBackfill(attempt = 1) {
    const maxAttempts = 5;
    const retryDelayMs = 30000;
    let api;
    try {
      api = this.homey.app.api;
    } catch { }
    if (!api) {
      if (attempt >= maxAttempts) {
        this.error(`[attemptInitialBackfill] Homey API still not ready after ${maxAttempts} attempts, `
          + 'giving up. Weekly profile will build up via live learning instead.');
        return;
      }
      this.log(`[attemptInitialBackfill] Homey API not ready yet (attempt ${attempt}/${maxAttempts}), `
        + `retrying in ${retryDelayMs / 1000}s...`);
      if (this.initialBackfillRetryTimeout) this.homey.clearTimeout(this.initialBackfillRetryTimeout);
      this.initialBackfillRetryTimeout = this.homey.setTimeout(() => {
        this.initialBackfillRetryTimeout = null;
        this.attemptInitialBackfill(attempt + 1).catch(this.error);
      }, retryDelayMs);
      return;
    }
    this.log('First initialization: Auto-starting load model retraining...');
    await this.retrainLoadModel(true);
  }

  async initDeviceValues() {
    if (typeof this.meterPowerHome !== 'number') this.meterPowerHome = 0;
    if (this.hasCapability('meter_power_hidden.home')) {
      await this.setCapabilityValue('meter_power_hidden.home', this.meterPowerHome).catch(this.error);
    }
    await super.initDeviceValues();
  }

  async onSettings({ newSettings, changedKeys }) {
    if (EnergyExclude.onlyHomeyEnergy(changedKeys)) return undefined;
    LoadSpread.urgent(this);
    const peakReason = PeakTariff.invalidReason(newSettings);
    if (peakReason) throw Error(this.homey.__(peakReason));
    if (changedKeys.includes('peakPreset')) this.peakSettingsPending = { preset: newSettings.peakPreset };
    else if (PeakTariff.leavesPreset(newSettings.peakPreset, changedKeys)) {
      this.peakSettingsPending = { custom: true };
    }
    if (changedKeys.includes('directionalNettingScheme')) {
      const resetMoney = !this.applyingPending;
      if (resetMoney) {
        this.meterMoney = {
          ...this.meterMoney,
          hour: 0,
          day: 0,
          month: 0,
          year: 0,
          ...(typeof this.meterMoney?.contract === 'number' ? { contract: 0 } : {}),
        };
        this.fixedMoney = { month: 0, year: 0 };
        await this.setStoreValue('fixedMoney', this.fixedMoney).catch((err) => this.error(err));
      }
      this.directionalBlockState = null;
      this.lastDirectionalSnapshot = null;
      this.markStoreDirty('directionalBlockState');
      this.markStoreDirty('lastDirectionalSnapshot');
      await this.flushDirtyStore({ force: true });
      if (resetMoney) {
        for (const cap of ['meter_money_this_hour', 'meter_money_this_day',
          'meter_money_this_month', 'meter_money_this_year',
          'meter_money_this_month_avg', 'meter_money_this_year_avg']) {
          await this.setCapability(cap, 0).catch(this.error);
        }
        if (typeof this.meterMoney.contract === 'number') await this.setCapability('meter_money_this_contract', 0).catch(this.error);
      }
    }
    if (changedKeys.includes('peakLoadIntervalMinutes')) {
      this.resetPeakWindow();
      await this.flushDirtyStore({ force: true });
      await this.updatePeakLoadCapabilityTitles().catch(this.error);
    }
    return super.onSettings({ newSettings, changedKeys });
  }

  async setCapability(capability, value) {
    await super.setCapability(capability, value);
    if (capability === 'measure_watt_grid') {
      const nowMs = Date.now();
      if (this.gridPowerTm) this.gridIntervalMs = FuseGuard.readingInterval(this.gridIntervalMs, nowMs - this.gridPowerTm);
      this.gridPowerTm = nowMs;
      try {
        this.recordPhasePower(nowMs);
        this.checkFuseOverload(this.gridPowerTm);
      } catch (err) {
        this.error('[Fuse]', err);
      }
      try {
        this.checkPhaseSetup(nowMs);
      } catch (err) {
        this.error('[Fuse]', err);
      }
      this.calculateHomePower().catch(this.error);
    }
  }

  async calculateHomePower() {
    try {
      const gridPower = this.getCapabilityValue('measure_watt_grid') || 0;

      let solarPower = 0;
      let hasPbthSolar = false;
      const solarDriver = this.homey.drivers.getDriver('solar');
      if (solarDriver) {
        const solarDevices = solarDriver.getDevices();
        if (solarDevices && solarDevices.length > 0) {
          hasPbthSolar = true;
          solarDevices.forEach((dev) => {
            solarPower += (dev.ds ? dev.getCapabilityValue(dev.ds.cmap.measure_source) || 0 : 0);
          });
        }
      }

      if (!hasPbthSolar) {
        const report = this.driver.lastEnergyReport;
        if (report && report.totalGenerated && typeof report.totalGenerated.W === 'number') {
          solarPower = report.totalGenerated.W;
        }
      }

      let batteryPower = 0;
      const batDriver = this.homey.drivers.getDriver('battery');
      if (batDriver) {
        batDriver.getDevices().forEach((dev) => {
          batteryPower += (dev.getCapabilityValue('measure_watt_avg') || 0);
        });
      }

      let evPower = 0;
      const evDriver = this.homey.drivers.getDriver('evCharger');
      if (evDriver) {
        evDriver.getDevices().forEach((dev) => {
          evPower += (dev.getCapabilityValue('measure_watt_avg') || 0);
        });
      }

      await this.setCapability('measure_watt_solar', Math.round(solarPower)).catch(this.error);
      await this.setCapability('measure_watt_battery', Math.round(batteryPower)).catch(this.error);
      await this.setCapability('measure_watt_evcharger', Math.round(evPower)).catch(this.error);

      const homePower = Math.round(gridPower + solarPower - batteryPower - evPower);

      const now = Date.now();
      if (this.negativeHome && this.negativeHome.add(now, homePower)) this.onNegativeHomeDay();
      FlowPairs.record(this, now, {
        grid: gridPower, solar: solarPower, battery: batteryPower, ev: evPower,
      });
      if (!Array.isArray(this.homePowerBuffer)) this.homePowerBuffer = [];
      const ceilingW = this.getHomePowerCeilingW();
      if (homePower <= ceilingW) {
        this.homePowerBuffer.push({ time: now, value: Math.max(0, homePower), grid: gridPower });
      }
      this.homePowerBuffer = this.homePowerBuffer.filter((e) => now - e.time <= 2 * 60 * 1000);
      const smoothedHomePower = this.homePowerBuffer.length > 0
        ? Math.round(this.homePowerBuffer.reduce((sum, e) => sum + e.value, 0) / this.homePowerBuffer.length)
        : Math.max(0, homePower);
      const safeHomePower = Math.max(0, Math.min(ceilingW, smoothedHomePower));
      const smoothedGridPower = this.homePowerBuffer.length > 0
        ? Math.round(this.homePowerBuffer.reduce((sum, e) => sum + e.grid, 0) / this.homePowerBuffer.length)
        : Math.round(gridPower);
      await this.setCapability('measure_watt_home', safeHomePower).catch(this.error);

      if (!Array.isArray(this.powerHistory)) this.powerHistory = [];
      if (typeof safeHomePower === 'number' && safeHomePower >= 0 && safeHomePower <= ceilingW) {
        const lastEntry = this.powerHistory[this.powerHistory.length - 1];
        if (!lastEntry || (now - lastEntry.time) > 5 * 60 * 1000) {
          this.powerHistory.push({ time: now, power: safeHomePower, grid: smoothedGridPower });
          if (this.powerHistory.length > 576) this.powerHistory.shift();
          if (!this.lastPowerHistorySaveTm || (now - this.lastPowerHistorySaveTm > 15 * 60 * 1000)) {
            this.fileStore.set('powerHistory', this.powerHistory);
            this.lastPowerHistorySaveTm = now;
          }
        }
      }
      if (this.lastHomePowerCalcTm) {
        const dt = now - this.lastHomePowerCalcTm;
        if (dt > 0 && dt < 300000) {
          const safePower = Math.max(0, this.lastHomePower || 0);
          const deltaKwh = (safePower * dt) / 3600000000;
          this.meterPowerHome = (this.meterPowerHome || 0) + deltaKwh;
          await this.setCapability('meter_power_hidden.home', Number(this.meterPowerHome.toFixed(4))).catch(this.error);
          this.markStoreDirty('meterPowerHome');
        }
      }
      this.lastHomePower = safeHomePower;
      this.lastHomePowerCalcTm = now;
    } catch (err) {
      this.error('Error calculating home power:', err);
    }
  }

  getActiveTariff(reading, tariff, exportTariff) {
    const tariffType = this.getSettings()?.tariff_type || 'dynamic';
    if (tariffType !== 'dynamic') return super.getActiveTariff(reading, tariff, exportTariff);

    let deltaMeter;
    if (this.meterMoney && typeof this.meterMoney.meterValue === 'number' && typeof reading.meterValue === 'number') {
      deltaMeter = reading.meterValue - this.meterMoney.meterValue;
    }
    if (typeof deltaMeter === 'number' && deltaMeter !== 0) {
      return super.getActiveTariff(reading, tariff, exportTariff);
    }

    const livePower = this.getCapabilityValue(this.ds.cmap.measure_source);
    if (typeof livePower === 'number') return livePower < 0 ? exportTariff : tariff;
    return tariff;
  }

  async addListeners() {
    await super.addListeners();
    await this.addPhaseListeners();
  }

  async addPhaseListeners() {
    this.phaseW = null;
    const src = this.sourceDevice;
    if (!src || !PHASE_CAPS.every((c) => (src.capabilities || []).includes(c))) return;
    this.phaseW = PHASE_CAPS.map((c) => {
      const v = src.capabilitiesObj && src.capabilitiesObj[c] && src.capabilitiesObj[c].value;
      return typeof v === 'number' ? v : null;
    });
    this.phaseSeen = this.phaseW.map((v) => typeof v === 'number' && v !== 0);
    this.phaseListenTm = Date.now();
    for (let i = 0; i < PHASE_CAPS.length; i += 1) {
      this.capabilityInstances[`phase${i + 1}`] = await src.makeCapabilityInstance(PHASE_CAPS[i], (value) => {
        if (typeof value !== 'number' || !this.phaseW) return;
        this.phaseW[i] = value;
        if (value !== 0) this.phaseSeen[i] = true;
      });
    }
    this.log(`registering ${PHASE_CAPS.join(', ')} capability listeners for ${src.name}`);
  }

  async addSourceCapGroup() {
    this.log(`${this.sourceDevice.name} energy data:`, JSON.stringify({
      energyObj: this.sourceDevice.energyObj, energy: this.sourceDevice.energy,
    }));
    await super.addSourceCapGroup();

    const capKey = (group) => ['p1', 'p2', 'n1', 'n2'].map((k) => (group && group[k]) || '').join('|');
    const groupKey = capKey(this.sourceCapGroup);
    let boundKey = await this.getStoreValue('directionalSourceCaps');
    if (typeof boundKey !== 'string') boundKey = capKey(this.driver.autoSourceCapGroup(this.sourceDevice));
    if (boundKey !== groupKey) {
      this.log(`Source capabilities changed (${boundKey} -> ${groupKey}) - re-anchoring import/export and peak-load state`);
      await this.reanchorExtraBaselines();
    }
    if (await this.getStoreValue('directionalSourceCaps') !== groupKey) {
      await this.setStoreValue('directionalSourceCaps', groupKey).catch(this.error);
    }
  }

  async handleUpdateMeter(reading) {
    if (PendingSetup.isDue(this)) await PendingSetup.applyIfDue(this).catch((err) => this.error(err));
    if (typeof this.directionalLastWatt === 'number') {
      await this.integrateDirectionalFromSignedPower(this.directionalLastWatt).catch((err) => this.error(err));
    } else {
      await this.updateDirectionalRegisters(this.lastGroupMeter.p1, this.lastGroupMeter.n1).catch((err) => this.error(err));
    }

    this._directionalTickDelta = await this.resolveDirectionalDelta().catch((err) => {
      this.error(err);
      return null;
    });
    this._taxRefundTick = await TaxRefundDevice.tickGrid(this, this.taxRefundConfig()).catch((err) => {
      this.error(err);
      return 0;
    });
    this.pendingTaxRefund = (this.pendingTaxRefund || 0) + this._taxRefundTick;

    if (typeof this.directionalMeter?.importValue === 'number') {
      await this.updatePeakLoad(reading).catch((err) => this.error(err));
      await this.updatePeakProjection(reading).catch((err) => this.error(err));
    }

    const splitActive = typeof this.directionalMeter?.exportValue === 'number';
    const periods = this.getPeriods(reading);
    this.notePeriodRolls(periods);
    if (this.directionalMeter) await this.updateSplitMeters(periods).catch((err) => this.error(err));
    if (splitActive) await this.updateSplitMoney(periods).catch((err) => this.error(err));

    await super.handleUpdateMeter(reading);
    this._directionalTickDelta = null;
    this._taxRefundTick = 0;
    if (periods.newDay) await GridDayLog.logYesterday(this).catch((err) => this.error(err));

    const boundary = periods.newHour || periods.newDay || periods.newMonth || periods.newYear;
    await this.flushDirtyStore({ force: boundary }).catch((err) => this.error(err));
  }

  async updateMeterFromMeasure(val) {
    const value = val === null ? this.polledWatt() : val;
    if (typeof value === 'number') this.directionalLastWatt = value;
    return super.updateMeterFromMeasure(val);
  }

  async integrateDirectionalFromSignedPower(value) {
    const nowTm = Date.now();
    if (!this.directionalPseudoState) {
      this.directionalPseudoState = { lastTm: nowTm, importTotal: 0, exportTotal: 0 };
      this.markStoreDirty('directionalPseudoState');
      return;
    }
    const deltaTm = nowTm - this.directionalPseudoState.lastTm;
    if (!(deltaTm > 0)) return;
    const deltaKwh = (Math.abs(value) * deltaTm) / 3600000000;
    if (value > 0) this.directionalPseudoState.importTotal += deltaKwh;
    else if (value < 0) this.directionalPseudoState.exportTotal += deltaKwh;
    this.directionalPseudoState.lastTm = nowTm;
    this.markStoreDirty('directionalPseudoState');
    await this.updateDirectionalRegisters(this.directionalPseudoState.importTotal, this.directionalPseudoState.exportTotal);
  }

  static BOOKKEEPING_KEY = 'bookkeeping';

  static BOOKKEEPING_KEYS = [
    'directionalPseudoState', 'peakLoad', 'peakHistory', 'splitMoney', 'directionalBlockState', 'taxCorrection',
    'directionalMeter', 'lastDirectionalSnapshot', 'lastPeakLoadReading',
    'lastDirectionalReadingHour', 'lastDirectionalReadingDay', 'lastDirectionalReadingMonth', 'lastDirectionalReadingYear',
    'lastDirectionalReadingContract',
    'meterPowerHome',
  ];

  async restoreBookkeeping() {
    if (this.bookkeepingRestored) await this.flushDirtyStore({ force: true });
    const keys = GridDevice.BOOKKEEPING_KEYS;
    const stored = this.getStoreValue(GridDevice.BOOKKEEPING_KEY);
    const book = {};
    keys.forEach((key) => {
      const value = stored ? stored[key] : this.getStoreValue(key);
      book[key] = value === undefined ? null : value;
    });
    const legacy = keys.filter((key) => this.getStoreKeys().includes(key));
    if (legacy.length > 0) {
      const saved = stored || await this.setStoreValue(GridDevice.BOOKKEEPING_KEY, book).then(() => true, (err) => {
        this.error(err);
        return false;
      });
      if (saved) {
        for (const key of legacy) await this.unsetStoreValue(key).catch(this.error);
        this.log(`Bookkeeping moved into one store value: ${legacy.join(', ')}`);
      }
    }
    this.bookkeepingRestored = true;
    return book;
  }

  markStoreDirty(key) {
    if (!this.dirtyStore) this.dirtyStore = new Set();
    this.dirtyStore.add(key);
  }

  async flushDirtyStore({ force = false } = {}) {
    if (!this.bookkeepingRestored || !this.dirtyStore || this.dirtyStore.size === 0) return;
    const nowTm = Date.now();
    if (!force && this.lastStoreFlushTm && (nowTm - this.lastStoreFlushTm) <= GenericDevice.STORE_FLUSH_MS) return;
    this.lastStoreFlushTm = nowTm;
    this.dirtyStore.clear();
    const book = {};
    GridDevice.BOOKKEEPING_KEYS.forEach((key) => {
      book[key] = this[key] === undefined ? null : this[key];
    });
    await this.setStoreValue(GridDevice.BOOKKEEPING_KEY, book).catch((err) => this.error(err));
  }

  async flushStore() {
    await this.flushDirtyStore({ force: true }).catch((err) => this.error(err));
    if (this.negativeHome) await this.setStoreValue('negativeHome', this.negativeHome.state()).catch((err) => this.error(err));
    return super.flushStore();
  }

  async reanchorExtraBaselines() {
    this.directionalMeter = { importValue: null, exportValue: null };
    this.lastDirectionalSnapshot = null;
    SPLIT_PERIODS.forEach((period) => {
      const key = `lastDirectionalReading${period[0].toUpperCase()}${period.slice(1)}`;
      if (this[key]) this[key] = { ...this[key], importValue: null, exportValue: null };
      this.markStoreDirty(key);
    });
    this.lastPeakLoadReading = null;
    this._directionalTickDelta = null;
    ['directionalMeter', 'lastDirectionalSnapshot', 'lastPeakLoadReading'].forEach((key) => this.markStoreDirty(key));
    await this.flushDirtyStore({ force: true });
  }

  taxRefundConfig() {
    return TaxRefundDevice.configFor(this);
  }

  async updateDirectionalRegisters(importValue, exportValue) {
    if (!this.directionalMeter) this.directionalMeter = { importValue: null, exportValue: null };
    if (typeof importValue === 'number') this.directionalMeter.importValue = importValue;
    if (typeof exportValue === 'number') this.directionalMeter.exportValue = exportValue;
    this.markStoreDirty('directionalMeter');
  }

  getDirectionalBlockMinutes() {
    const setting = this.getSettings().directionalBlockMinutes;
    if (!setting || setting === 'auto') return this.priceInterval || 60;
    const n = Number(setting);
    return [15, 30, 45, 60].includes(n) ? n : (this.priceInterval || 60);
  }

  getPeakLoadIntervalMinutes() {
    const setting = this.getSettings().peakLoadIntervalMinutes;
    const n = Number(setting);
    return [15, 30, 60].includes(n) ? n : 15;
  }

  getConnectionLimitW() {
    return GridConnection.limitFromSettings(this.getSettings());
  }

  getHomePowerCeilingW() {
    return this.getConnectionLimitW() * GridConnection.PLAUSIBILITY_FACTOR;
  }

  async updatePeakLoadCapabilityTitles() {
    const intervalMinutes = this.getPeakLoadIntervalMinutes();
    const minUnit = { ru: 'мин', ar: 'د' };
    const manifestOptions = this.driver.manifest.capabilitiesOptions || {};
    const wanted = {};
    [
      'measure_watt_peak.day', 'measure_watt_peak.month', 'measure_watt_peak.year', 'measure_watt_peak.billed',
      'measure_watt_peak_export.day', 'measure_watt_peak_export.month', 'measure_watt_peak_export.year',
    ].forEach((capId) => {
      const baseTitle = (manifestOptions[capId] || {}).title || {};
      const title = {};
      Object.keys(baseTitle).forEach((locale) => {
        title[locale] = `${intervalMinutes} ${minUnit[locale] || 'min'} ${baseTitle[locale]}`;
      });
      wanted[capId] = { title };
    });
    await DeviceMigrator.syncCapabilityOptions(this, wanted);
  }

  async resolveDirectionalDelta() {
    const { importValue, exportValue } = this.directionalMeter || {};
    if (typeof importValue !== 'number' || typeof exportValue !== 'number') return null;
    if (!this.tariffHistory || typeof this.tariffHistory.current !== 'number') return null;

    const now = new Date();

    if (!this.lastDirectionalSnapshot) {
      this.lastDirectionalSnapshot = { importValue, exportValue, tm: now.getTime() };
      this.markStoreDirty('lastDirectionalSnapshot');
      return null;
    }

    const deltaImport = importValue - this.lastDirectionalSnapshot.importValue;
    const deltaExport = exportValue - this.lastDirectionalSnapshot.exportValue;
    if (!Number.isFinite(deltaImport) || !Number.isFinite(deltaExport)) return null;
    if (deltaImport === 0 && deltaExport === 0) return null;

    const lastTm = this.lastDirectionalSnapshot.tm;
    this.lastDirectionalSnapshot = { importValue, exportValue, tm: now.getTime() };
    this.markStoreDirty('lastDirectionalSnapshot');

    return {
      deltaImport, deltaExport, now, lastTm, importValue, exportValue,
    };
  }

  async getMoneyDeltaOverride() {
    const scheme = this.getSettings().directionalNettingScheme || 'perDirection';
    if (scheme === 'continuousNet') return null;
    if (typeof this.directionalMeter?.exportValue !== 'number') return null;

    const resolved = this._directionalTickDelta;
    if (!resolved) return 0;
    const {
      deltaImport, deltaExport, now, lastTm,
    } = resolved;

    if (scheme === 'fixedBlock') {
      return this.computeFixedBlockDeltaMoney(deltaImport, deltaExport, now);
    }
    const priceInterval = this.priceInterval || 60;
    const { tariff: effImportTariff, exportTariff: effExportTariff } = MeterHelpers.getPeriodTariff(
      this.tariffHistory,
      priceInterval,
      now,
      lastTm,
      undefined,
      this.timeZone,
    );
    return (deltaImport * effImportTariff) - (deltaExport * effExportTariff);
  }

  async restoreHistoryExtra(api, starts, cache = new Map(), periods = Object.keys(starts), rolled = this.watchPeriodRolls()) {
    const group = this.sourceCapGroup || {};
    if (typeof this.directionalLastWatt === 'number' || !group.p1) return [];
    const missing = new Set();
    const sourceId = this.getSettings().homey_device_id;
    const meters = this.lastGroupMeter || {};
    const at = async (role, ms) => {
      if (!group[role] || !Number.isFinite(meters[role])) return null;
      const g = await ContractYear.growthSince(api, sourceId, [group[role]], ms, { nowValue: meters[role], cache }).catch(() => null);
      return typeof g === 'number' ? meters[role] - g : null;
    };
    const round = (v) => Math.round(v * 10000) / 10000;
    for (const period of periods) {
      const [prevMs, startMs] = starts[period];
      const imp = await at('p1', startMs);
      if (rolled(period)) continue;
      if (typeof imp !== 'number') {
        missing.add(period);
        continue;
      }
      const exp = await at('n1', startMs);
      if (rolled(period)) continue;
      const key = `lastDirectionalReading${period[0].toUpperCase()}${period.slice(1)}`;
      const old = this[key] || {};
      this[key] = { importValue: imp, exportValue: typeof exp === 'number' ? exp : old.exportValue, homeFromBalance: true };
      this.markStoreDirty(key);
      const impPrev = await at('p1', prevMs);
      const expPrev = await at('n1', prevMs);
      if (rolled(period)) continue;
      if (typeof impPrev !== 'number' || (group.n1 && (typeof exp !== 'number' || typeof expPrev !== 'number'))) missing.add(period);
      if (typeof impPrev === 'number' && this.hasCapability(`meter_kwh_last_${period}.imported`)) {
        await this.setCapability(`meter_kwh_last_${period}.imported`, round(imp - impPrev)).catch(this.error);
      }
      if (typeof exp === 'number' && typeof expPrev === 'number' && this.hasCapability(`meter_kwh_last_${period}.exported`)) {
        await this.setCapability(`meter_kwh_last_${period}.exported`, round(exp - expPrev)).catch(this.error);
      }
    }
    return [...missing];
  }

  async keepYearAsContract() {
    await super.keepYearAsContract();
    if (!this.lastDirectionalReadingYear) return;
    const { importValue, exportValue } = this.lastDirectionalReadingYear;
    this.lastDirectionalReadingContract = { importValue, exportValue };
    this.markStoreDirty('lastDirectionalReadingContract');
    for (const sub of ['imported', 'exported']) {
      await this.setCapability(`meter_kwh_this_contract.${sub}`, this.getCapabilityValue(`meter_kwh_this_year.${sub}`)).catch(this.error);
      await this.setCapability(`meter_kwh_last_contract.${sub}`, this.getCapabilityValue(`meter_kwh_last_year.${sub}`)).catch(this.error);
    }
  }

  async rebaseContractExtra(api, starts) {
    this.lastDirectionalReadingContract = null;
    this.markStoreDirty('lastDirectionalReadingContract');
    for (const sub of ['imported', 'exported']) await this.setCapability(`meter_kwh_last_contract.${sub}`, null).catch(this.error);
    if (api) await this.restoreHistoryExtra(api, starts, new Map(), ['contract']);
  }

  contractEnergyMoney(yearEnergy) {
    const year = this.lastDirectionalReadingYear;
    const contract = this.lastDirectionalReadingContract;
    const money = this.splitMoney && this.splitMoney.year;
    const { importValue: nowImp, exportValue: nowExp } = this.directionalMeter || {};
    if (typeof nowExp !== 'number') return super.contractEnergyMoney(yearEnergy);
    const since = this.getStoreValue('moneySince');
    if (typeof since === 'number' && this.lastReadingContract.meterValue < since && this.lastReadingYear.meterValue < since) return yearEnergy;
    if (!year || !contract || !money) return 0;
    const imported = money.imported - ((this.fixedMoney && this.fixedMoney.year) || 0);
    const next = imported * kwhRatio(nowImp, year.importValue, contract.importValue)
      - money.exported * kwhRatio(nowExp, year.exportValue, contract.exportValue);
    return yearEnergy + next - (imported - money.exported);
  }

  async rebaseMoney(old, opts) {
    if (!opts && typeof this.directionalMeter?.exportValue === 'number' && this.splitMoney) {
      this.moneyRebase = old;
      return;
    }
    await super.rebaseMoney(old, opts);
  }

  async rebaseLastMoney(oldKwh, newKwh, opts) {
    if (!opts && typeof this.directionalMeter?.exportValue === 'number' && this.splitMoney) {
      this.lastMoneyRebase = true;
      return;
    }
    await super.rebaseLastMoney(oldKwh, newKwh, opts);
  }

  async onPeriodsRebased() {
    const old = this.moneyRebase;
    const lastMoney = this.lastMoneyRebase;
    this.moneyRebase = null;
    this.lastMoneyRebase = null;
    const before = { month: { ...this.lastDirectionalReadingMonth }, year: { ...this.lastDirectionalReadingYear } };
    const lastBefore = {};
    for (const period of ['month', 'year']) {
      for (const sub of ['imported', 'exported']) lastBefore[`${period}.${sub}`] = this.getCapabilityValue(`meter_kwh_last_${period}.${sub}`);
    }
    let api = null;
    try {
      api = this.homey.app.api;
    } catch {
    }
    if (api) {
      const starts = HistoryRestore.periodStarts(TimeHelpers.toLocalDate(new Date(), this.timeZone), this.startDay, this.startMonth, this.timeZone);
      await ContractYear.serial(() => this.restoreHistoryExtra(api, starts, new Map(), ['month', 'year'])).catch(this.error);
    }
    if (old) await this.rebaseSplitMoney(old, before).catch(this.error);
    if (lastMoney) await this.rebaseSplitLastMoney(lastBefore).catch(this.error);
  }

  async onTotalsTakenOver(totals, money, other) {
    const taken = Object.keys(totals);
    const periods = ['month', 'year'].filter((p) => taken.some((id) => id.endsWith(p)));
    if (!periods.length) return;
    const keyOf = (period) => `lastDirectionalReading${period[0].toUpperCase()}${period.slice(1)}`;
    const exported = (id) => {
      const period = id.slice(5);
      if (id.startsWith('last_')) return this.getCapabilityValue(`meter_kwh_last_${period}.exported`);
      const base = this[keyOf(period)];
      const { exportValue } = this.directionalMeter || {};
      return base && typeof base.exportValue === 'number' && typeof exportValue === 'number' ? exportValue - base.exportValue : null;
    };
    const before = Object.fromEntries(taken.map((id) => [id, exported(id)]));
    const fieldOf = (id) => {
      const name = id.slice(5);
      return id.startsWith('last_') ? `last${name[0].toUpperCase()}${name.slice(1)}` : name;
    };
    const ownRate = (id) => {
      const kwh = exported(id);
      const amount = ((this.splitMoney || {})[fieldOf(id)] || {}).exported;
      return kwh > 1 && typeof amount === 'number' ? amount / kwh : null;
    };
    const rates = Object.fromEntries(['this_year', 'this_month', ...taken].map((id) => [id, ownRate(id)]));
    const { currentExport } = this.tariffHistory || {};
    const rateFor = (id) => [rates[id], rates.this_year, rates.this_month, currentExport].find((r) => typeof r === 'number');
    let api = null;
    try {
      api = this.homey.app.api;
    } catch {
    }
    if (api) {
      const starts = HistoryRestore.periodStarts(TimeHelpers.toLocalDate(new Date(), this.timeZone), this.startDay, this.startMonth, this.timeZone);
      await ContractYear.serial(() => this.restoreHistoryExtra(api, starts, new Map(), periods)).catch(this.error);
    }
    const kwhOf = (id, sub) => {
      const cap = `meter_kwh_${id}.${sub}`;
      return other && other.hasCapability(cap) ? other.getCapabilityValue(cap) : null;
    };
    const { importValue, exportValue } = this.directionalMeter || {};
    const partial = new Set();
    for (const id of taken) {
      const [imp, exp] = [kwhOf(id, 'imported'), kwhOf(id, 'exported')];
      if (typeof imp !== 'number' || typeof exp !== 'number') continue;
      if (Math.abs(imp - exp - totals[id]) > Math.max(1, (imp + exp) * 0.005)) {
        partial.add(id);
        continue;
      }
      if (id.startsWith('last_')) {
        await this.setCapability(`meter_kwh_${id}.imported`, imp).catch(this.error);
        await this.setCapability(`meter_kwh_${id}.exported`, exp).catch(this.error);
      } else if (typeof importValue === 'number' && typeof exportValue === 'number') {
        const key = keyOf(id.slice(5));
        this[key] = { ...this[key], importValue: importValue - imp, exportValue: exportValue - exp };
      }
    }
    for (const id of taken.filter((t) => t.startsWith('this_'))) {
      const key = keyOf(id.slice(5));
      if (this[key]) this[key] = { ...this[key], homeFromBalance: true };
      this.markStoreDirty(key);
    }
    if (!this.splitMoney || !this.meterMoney) return;
    for (const id of taken) {
      if (money[id] === undefined) continue;
      const field = fieldOf(id);
      const old = !partial.has(id) && other && other.splitMoney && other.splitMoney[field];
      const present = (this.splitMoney[field] && this.splitMoney[field].exported) || 0;
      const after = exported(id);
      const extra = typeof after === 'number' ? after - (before[id] || 0) : 0;
      const exportMoney = old && old.exported ? old.exported : present + (extra * (rateFor(id) || 0));
      this.splitMoney[field] = { imported: this.meterMoney[field] + exportMoney, exported: exportMoney };
      await this.setCapability(`meter_money_${id}.imported`, this.splitMoney[field].imported).catch(this.error);
      await this.setCapability(`meter_money_${id}.exported`, exportMoney).catch(this.error);
    }
    this.markStoreDirty('splitMoney');
  }

  async rebaseSplitLastMoney(before) {
    const fixed = this.fullPeriodFixedMoney();
    const ratio = (period, sub) => {
      const r = this.getCapabilityValue(`meter_kwh_last_${period}.${sub}`) / before[`${period}.${sub}`];
      return Number.isFinite(r) && r >= 0 ? r : 1;
    };
    const energyDelta = {};
    for (const period of ['month', 'year']) {
      const key = `last${period[0].toUpperCase()}${period.slice(1)}`;
      const money = this.splitMoney[key];
      if (!money) continue;
      const next = {
        imported: ((money.imported - fixed[period]) * ratio(period, 'imported')) + fixed[period],
        exported: money.exported * ratio(period, 'exported'),
      };
      energyDelta[period] = (next.imported - next.exported) - (money.imported - money.exported);
      this.splitMoney[key] = next;
      await this.setCapability(`meter_money_last_${period}.imported`, next.imported).catch(this.error);
      await this.setCapability(`meter_money_last_${period}.exported`, next.exported).catch(this.error);
    }
    this.markStoreDirty('splitMoney');
    await super.rebaseLastMoney(null, null, { energyDelta });
  }

  async rebaseSplitMoney(old, before) {
    const { importValue: nowImp, exportValue: nowExp } = this.directionalMeter;
    const energyDelta = {};
    for (const period of ['month', 'year']) {
      const b = before[period];
      const a = this[`lastDirectionalReading${period[0].toUpperCase()}${period.slice(1)}`];
      const money = this.splitMoney[period];
      if (!a || !money) continue;
      const next = {
        imported: money.imported * kwhRatio(nowImp, b.importValue, a.importValue),
        exported: money.exported * kwhRatio(nowExp, b.exportValue, a.exportValue),
      };
      energyDelta[period] = (next.imported - next.exported) - (money.imported - money.exported);
      this.splitMoney[period] = next;
      await this.setCapability(`meter_money_this_${period}.imported`, next.imported).catch(this.error);
      await this.setCapability(`meter_money_this_${period}.exported`, next.exported).catch(this.error);
    }
    this.markStoreDirty('splitMoney');
    await super.rebaseMoney(old, { energyDelta });
  }

  async updateSplitMeters(periods) {
    const split = typeof this.directionalMeter.exportValue === 'number';
    const now = { importValue: split ? this.directionalMeter.importValue : null, exportValue: this.directionalMeter.exportValue, homeValue: this.meterPowerHome };
    const list = this.contractStart ? SPLIT_PERIODS : SPLIT_PERIODS.filter((p) => p !== 'contract');
    for (const period of list) {
      const key = `lastDirectionalReading${period[0].toUpperCase()}${period.slice(1)}`;
      if (!this[key]) this[key] = { ...now };
      const base = this[key];
      const isNew = periods[`new${period[0].toUpperCase()}${period.slice(1)}`];
      if (period !== 'contract') {
        if (typeof base.homeValue !== 'number') base.homeFromBalance = true;
        if (base.homeFromBalance && (!isNew || typeof base.homeValue !== 'number')) base.homeValue = this.homeValueAtStart(period);
      }
      for (const [field, sub] of SPLIT_FIELDS) {
        if (typeof now[field] !== 'number') continue;
        if (typeof base[field] !== 'number') base[field] = now[field];
        const val = Math.round((now[field] - base[field]) * 10000) / 10000;
        const last = `meter_kwh_last_${period}.${sub}`;
        if (isNew && this.hasCapability(last)) await this.setCapability(last, val).catch((err) => this.error(err));
        const cap = `meter_kwh_this_${period}.${sub}`;
        if (this.hasCapability(cap)) await this.setCapability(cap, isNew ? 0 : val).catch((err) => this.error(err));
      }
      if (isNew) this[key] = { ...now };
      this.markStoreDirty(key);
    }
  }

  homeValueAtStart(period) {
    const cap = (d, c) => (d.hasCapability(c) && typeof d.getCapabilityValue(c) === 'number' ? d.getCapabilityValue(c) : 0);
    const sum = (driverId, c) => {
      try {
        return this.homey.drivers.getDriver(driverId).getDevices().reduce((a, d) => a + cap(d, c), 0);
      } catch {
        return 0;
      }
    };
    const home = cap(this, `meter_kwh_this_${period}`) + sum('solar', `meter_kwh_this_${period}`) + sum('battery', `meter_kwh_this_${period}.discharged`)
      - sum('battery', `meter_kwh_this_${period}.charged`) - sum('evCharger', `meter_kwh_this_${period}`);
    return (this.meterPowerHome || 0) - Math.max(0, home);
  }

  async updateSplitMoney(periods) {
    if (!this.splitMoney) {
      this.splitMoney = {
        day: { imported: 0, exported: 0 },
        month: { imported: 0, exported: 0 },
        year: { imported: 0, exported: 0 },
        lastDay: { imported: 0, exported: 0 },
        lastMonth: { imported: 0, exported: 0 },
        lastYear: { imported: 0, exported: 0 },
      };
    }
    const money = { ...this.splitMoney };
    if (!money.day) money.day = { imported: 0, exported: 0 };
    if (!money.lastDay) money.lastDay = { imported: 0, exported: 0 };

    let deltaImportMoney = 0;
    let deltaExportMoney = 0;
    const resolved = this._directionalTickDelta;
    if (resolved) {
      const {
        deltaImport, deltaExport, now, lastTm,
      } = resolved;
      const priceInterval = this.priceInterval || 60;
      const { tariff: effImportTariff, exportTariff: effExportTariff } = MeterHelpers.getPeriodTariff(
        this.tariffHistory,
        priceInterval,
        now,
        lastTm,
        undefined,
        this.timeZone,
      );
      deltaImportMoney = deltaImport * effImportTariff;
      deltaExportMoney = deltaExport * effExportTariff;
    }
    deltaImportMoney -= this._taxRefundTick || 0;

    if (periods.newDay) {
      money.lastDay = { ...money.day };
      await this.setCapability('meter_money_last_day.imported', money.lastDay.imported).catch((err) => this.error(err));
      await this.setCapability('meter_money_last_day.exported', money.lastDay.exported).catch((err) => this.error(err));
      money.day = { imported: 0, exported: 0 };
    }
    if (periods.newMonth) {
      money.lastMonth = { ...money.month };
      await this.setCapability('meter_money_last_month.imported', money.lastMonth.imported).catch((err) => this.error(err));
      await this.setCapability('meter_money_last_month.exported', money.lastMonth.exported).catch((err) => this.error(err));
      money.month = { imported: 0, exported: 0 };
    }
    if (periods.newYear) {
      money.lastYear = { ...money.year };
      await this.setCapability('meter_money_last_year.imported', money.lastYear.imported).catch((err) => this.error(err));
      await this.setCapability('meter_money_last_year.exported', money.lastYear.exported).catch((err) => this.error(err));
      money.year = { imported: 0, exported: 0 };
    }

    let markup = 0;
    if (periods.newHour) markup += (this.getSettings().markup_hour || 0);
    if (periods.newDay) markup += (this.getSettings().markup_day || 0);
    if (periods.newMonth) markup += (this.getSettings().markup_month || 0);

    money.day.imported += deltaImportMoney;
    money.day.exported += deltaExportMoney;
    money.month.imported += deltaImportMoney;
    money.month.exported += deltaExportMoney;
    money.year.imported += deltaImportMoney;
    money.year.exported += deltaExportMoney;
    money.day.imported += markup;
    money.month.imported += markup;
    money.year.imported += markup;

    await this.setCapability('meter_money_this_day.imported', money.day.imported).catch((err) => this.error(err));
    await this.setCapability('meter_money_this_day.exported', money.day.exported).catch((err) => this.error(err));
    await this.setCapability('meter_money_this_month.imported', money.month.imported).catch((err) => this.error(err));
    await this.setCapability('meter_money_this_month.exported', money.month.exported).catch((err) => this.error(err));
    await this.setCapability('meter_money_this_year.imported', money.year.imported).catch((err) => this.error(err));
    await this.setCapability('meter_money_this_year.exported', money.year.exported).catch((err) => this.error(err));

    this.splitMoney = money;
    this.markStoreDirty('splitMoney');
  }

  async updatePeakLoad(reading) {
    const { importValue, exportValue } = this.directionalMeter;

    if (!this.lastPeakLoadReading) {
      this.lastPeakLoadReading = { importValue, exportValue };
      this.markStoreDirty('lastPeakLoadReading');
      return;
    }

    const deltaImportKwh = Math.max(0, importValue - this.lastPeakLoadReading.importValue);
    const hasExport = typeof exportValue === 'number' && typeof this.lastPeakLoadReading.exportValue === 'number';
    const deltaExportKwh = hasExport ? Math.max(0, exportValue - this.lastPeakLoadReading.exportValue) : 0;
    this.lastPeakLoadReading = { importValue, exportValue };
    this.markStoreDirty('lastPeakLoadReading');

    if (!this.peakLoad) {
      this.peakLoad = {
        slotStart: null,
        importKwhInSlot: 0,
        exportKwhInSlot: 0,
        day: { max: null, day: null, month: null },
        month: { max: null, month: null, year: null },
        year: { max: null, year: null },
        exportDay: { max: null, day: null, month: null },
        exportMonth: { max: null, month: null, year: null },
        exportYear: { max: null, year: null },
      };
    }

    const intervalMinutes = this.getPeakLoadIntervalMinutes();
    const slotStart = MeterHelpers.startOfBlock(reading.meterTm, intervalMinutes, this.timeZone);
    if (this.peakLoad.slotStart === null) {
      this.peakLoad.slotStart = slotStart;
    } else if (slotStart !== this.peakLoad.slotStart) {
      const slotHours = intervalMinutes / 60;
      const importAvgW = Math.round((this.peakLoad.importKwhInSlot / slotHours) * 1000);
      await this.checkPeakMax('measure_watt_peak', this.peakLoad.day, this.peakLoad.month, this.peakLoad.year, importAvgW, reading);
      await this.recordPeakWindow(this.peakLoad.slotStart, importAvgW);
      if (hasExport) {
        const exportAvgW = Math.round((this.peakLoad.exportKwhInSlot / slotHours) * 1000);
        await this.checkPeakMax(
          'measure_watt_peak_export',
          this.peakLoad.exportDay,
          this.peakLoad.exportMonth,
          this.peakLoad.exportYear,
          exportAvgW,
          reading,
        );
      }
      this.peakLoad.importKwhInSlot = 0;
      this.peakLoad.exportKwhInSlot = 0;
      this.peakLoad.slotStart = slotStart;
    }

    this.peakLoad.importKwhInSlot += deltaImportKwh;
    if (hasExport) this.peakLoad.exportKwhInSlot += deltaExportKwh;

    this.markStoreDirty('peakLoad');
  }

  getMonthPeakW(reading) {
    const month = this.peakLoad && this.peakLoad.month;
    if (!month || typeof month.max !== 'number') return null;
    if (reading && (month.month !== reading.month || month.year !== reading.year)) return null;
    return month.max;
  }

  resetPeakWindow() {
    if (!this.peakLoad) return;
    this.peakLoad.slotStart = null;
    this.peakLoad.importKwhInSlot = 0;
    this.peakLoad.exportKwhInSlot = 0;
    this.markStoreDirty('peakLoad');
  }

  async applyPeakSettingsChange() {
    const pending = this.peakSettingsPending;
    this.peakSettingsPending = null;
    if (!pending) return;
    const before = this.getSettings().peakLoadIntervalMinutes;
    if (pending.custom) await this.setSettings({ peakPreset: 'custom' });
    else if (PeakTariff.PRESETS[pending.preset]) await this.setSettings(PeakTariff.PRESETS[pending.preset]);
    this.peakConfig = PeakTariff.configFromSettings(this.getSettings());
    if (this.getSettings().peakLoadIntervalMinutes !== before) {
      this.resetPeakWindow();
      await this.updatePeakLoadCapabilityTitles();
    }
    this.log(`Capacity tariff: ${JSON.stringify({ ...this.peakConfig, months: this.peakConfig.months && [...this.peakConfig.months] })}`);
  }

  async seedPeakHistory() {
    const cfg = this.peakConfig;
    const local = TimeHelpers.toLocalDate(new Date(), this.timeZone);
    const monthKey = PeakTariff.monthKeyOf(local);
    const h = this.peakHistory;
    if (!h || h.month !== monthKey || h.sig !== PeakTariff.signature(cfg)) {
      const { month, day } = this.peakLoad || {};
      const sameWindow = !h || String(h.sig).split('|')[0] === String(cfg.windowMin);
      const seedable = sameWindow && month && typeof month.max === 'number' && !PeakTariff.hasWeighting(cfg)
        && `${month.year}-${String(month.month + 1).padStart(2, '0')}` === monthKey;
      const today = seedable && day && day.max === month.max && day.day === local.getDate() && day.month === local.getMonth();
      this.peakHistory = seedable
        ? PeakTariff.recordWindow(null, cfg, { monthKey, dayKey: today ? PeakTariff.dayKeyOf(local) : 'seed', weightedW: month.max })
        : null;
      this.markStoreDirty('peakHistory');
    }
    await this.setCapability('measure_watt_peak.billed', PeakTariff.billedW(this.peakHistory, cfg, monthKey)).catch(this.error);
  }

  async recordPeakWindow(startMs, avgW) {
    const cfg = this.peakConfig;
    const local = TimeHelpers.toLocalDate(new Date(startMs), this.timeZone || this.homey.clock.getTimezone());
    const monthKey = PeakTariff.monthKeyOf(local);
    this.peakHistory = PeakTariff.recordWindow(this.peakHistory, cfg, {
      monthKey,
      dayKey: PeakTariff.dayKeyOf(local),
      weightedW: avgW * PeakTariff.weightAt(cfg, local),
    });
    this.markStoreDirty('peakHistory');
    await this.setCapability('measure_watt_peak.billed', PeakTariff.billedW(this.peakHistory, cfg, monthKey)).catch(this.error);
  }

  getPeakState(atMs = Date.now()) {
    const cfg = this.peakConfig;
    const fillW = cfg.selection === 'max' ? 0 : this.getExpectedDailyPeakW();
    const m = this.peakStateMemo;
    if (m && m.atMs === atMs && m.history === this.peakHistory && m.cfg === cfg && m.fillW === fillW) return m.state;
    const local = TimeHelpers.toLocalDate(new Date(atMs), this.timeZone || this.homey.clock.getTimezone());
    const t = PeakTariff.threshold(this.peakHistory, cfg, {
      monthKey: PeakTariff.monthKeyOf(local), dayKey: PeakTariff.dayKeyOf(local), fillW,
    });
    const weight = PeakTariff.weightAt(cfg, local);
    let limitW = null;
    if (t.thresholdW === Infinity || (t.thresholdW !== null && weight <= 0)) limitW = Infinity;
    else if (t.thresholdW !== null) limitW = Math.round(t.thresholdW / weight);
    const state = { ...t, weight, limitW };
    this.peakStateMemo = {
      atMs, history: this.peakHistory, cfg, fillW, state,
    };
    return state;
  }

  getFuseLimitW() {
    const limitW = this.getConnectionLimitW();
    return limitW > 0 ? FuseGuard.withMargin(limitW, this.getSettings().fuseMarginPct) : null;
  }

  getPhaseFuseLimitW() {
    const s = this.getSettings();
    return FuseGuard.withMargin(GridConnection.phaseLimitFromSettings(s) || GridConnection.DEFAULT_LIMIT_W / 3, s.fuseMarginPct);
  }

  getPhasePowerW(now = Date.now()) {
    if (Number(this.getSettings().connectionPhases) === 1 || !this.phaseW || !this.phaseSeen.every(Boolean)) return null;
    if (this.phaseW.some((w) => typeof w !== 'number') || this.isGridPowerStale(now)) return null;
    return this.phaseW;
  }

  checkPhaseSetup(now) {
    if (!this.phaseW || !this.phaseSeen) return;
    const one = Number(this.getSettings().connectionPhases) === 1;
    const three = this.phaseSeen.every(Boolean);
    const onlyL1 = this.phaseSeen[0] && !this.phaseSeen[1] && !this.phaseSeen[2] && now - this.phaseListenTm >= PHASE_CHECK_MS;
    let kind = null;
    if (one && three) kind = 'phase_setup_three';
    else if (!one && onlyL1) kind = 'phase_setup_one';
    else if (!(one ? onlyL1 : three)) return;
    const key = `phase|${this.getName()}`;
    if (kind) SetupNotice.notify(this.homey, key, kind, this.homey.__(kind, { name: this.getName() }), now).catch(this.error);
    else SetupNotice.clear(this.homey, key);
    if (kind === this.phaseSetup()) return;
    this.phaseSetupKind = kind;
    this.log(`[Fuse] phase setup ${kind || 'ok'}`);
    this.setStoreValue('phaseSetupNotified', kind).catch(this.error);
    this.updateWarning().catch(this.error);
  }

  onNegativeHomeDay() {
    this.setStoreValue('negativeHome', this.negativeHome.state()).catch(this.error);
    const key = `negative_home|${this.getName()}`;
    if (this.negativeHome.warned()) {
      this.log('[Home] home power often negative: double counted or missing source');
      SetupNotice.notify(this.homey, key, 'negative', this.homey.__('warning_negative_home', { name: this.getName() })).catch(this.error);
    } else SetupNotice.clear(this.homey, key);
    this.updateWarning().catch(this.error);
  }

  phaseSetup() {
    if (this.phaseSetupKind === undefined) this.phaseSetupKind = this.getStoreValue('phaseSetupNotified') || null;
    return this.phaseSetupKind;
  }

  onAdded() {
    super.onAdded();
    this.refreshGridWarnings();
  }

  onDeleted() {
    super.onDeleted();
    this.refreshGridWarnings();
  }

  refreshGridWarnings() {
    this.homey.setTimeout(() => {
      this.driver.getDevices().forEach((d) => {
        if (d !== this && !d.isDestroyed && !d.isDeleted && typeof d.updateWarning === 'function') d.updateWarning().catch((err) => d.error(err));
      });
    }, 1000);
  }

  deviceWarning() {
    const kind = this.phaseSetup();
    return GridConnection.multipleWarning(this.homey)
      || (kind ? this.homey.__(kind, { name: this.getName() }) : null)
      || (this.negativeHome && this.negativeHome.warned() ? this.homey.__('warning_negative_home', { name: this.getName() }) : null)
      || super.deviceWarning();
  }

  trustsLearnedPhases(now = Date.now()) {
    return !(now < (this.phaseDistrustUntil || 0));
  }

  recordPhasePower(now) {
    const phaseW = this.getPhasePowerW(now);
    if (!phaseW) return;
    if (!this.phaseHistory) this.phaseHistory = [];
    this.phaseHistory.push({ tm: now, w: [...phaseW] });
    while (this.phaseHistory.length && now - this.phaseHistory[0].tm > PHASE_HISTORY_MS) this.phaseHistory.shift();
  }

  getPhaseMeanW(fromMs, toMs) {
    const list = (this.phaseHistory || []).filter((e) => e.tm >= fromMs && e.tm <= toMs);
    if (!list.length) return null;
    return [0, 1, 2].map((i) => list.reduce((a, e) => a + e.w[i], 0) / list.length);
  }

  getPhaseRoomW(spec, now = Date.now(), { withYield = false } = {}) {
    let phaseW = this.getPhasePowerW(now);
    if (!phaseW) return null;
    if (withYield) {
      const y = this.getPhaseYieldW(now);
      phaseW = phaseW.map((w, i) => w - y[i]);
    }
    return Math.round(FuseGuard.phaseRoomW({
      phaseW, limitW: this.getPhaseFuseLimitW(), spec, reservedW: this.reservedPhaseW(now),
    }));
  }

  getPhaseExportRoomW(spec, now = Date.now()) {
    const phaseW = this.getPhasePowerW(now);
    if (!phaseW) return null;
    return Math.round(FuseGuard.phaseRoomW({ phaseW: phaseW.map((w) => -w), limitW: this.getPhaseFuseLimitW(), spec }));
  }

  getPhaseYieldW(now = Date.now()) {
    const y = [0, 0, 0];
    const trust = this.trustsLearnedPhases(now);
    this.yieldingBatteries(now).forEach(({ d, w }) => {
      try {
        const spec = typeof d.fusePhases === 'function' ? d.fusePhases(trust) : null;
        if (spec && spec.known) {
          FuseGuard.perPhaseW(w, spec).forEach((x, i) => {
            y[i] += x;
          });
        }
      } catch {
      }
    });
    return y;
  }

  getHardLimitW() {
    const contracted = this.peakConfig.hardLimitW;
    const fuse = this.getFuseLimitW();
    if (contracted > 0) return fuse ? Math.min(contracted, fuse) : contracted;
    return fuse;
  }

  getMaxExportW() {
    const s = this.getSettings();
    if (s.exportLimit !== true) return null;
    const w = Number(s.maxExportW);
    return Number.isFinite(w) && w >= 0 ? w : null;
  }

  getExportMarginW() {
    const w = Number(this.getSettings().exportMarginW);
    return Number.isFinite(w) && w >= 0 ? w : null;
  }

  getExportCapRoomW() {
    const cap = this.getMaxExportW();
    if (cap === null) return null;
    return Math.round(cap + (this.getCapabilityValue('measure_watt_grid') || 0));
  }

  getExportHeadroomW() {
    const fuse = this.getFuseLimitW();
    if (!fuse) return null;
    return Math.round(fuse - FuseGuard.CONTROL_RESERVE_W - Math.max(0, -(this.getCapabilityValue('measure_watt_grid') || 0)));
  }

  importReservations(now = Date.now()) {
    if (!this.importReserves) return [];
    const out = [];
    this.importReserves.forEach((r, charger) => {
      if (now >= r.untilMs) {
        this.importReserves.delete(charger);
        return;
      }
      out.push({ charger, w: Math.max(0, r.w - Math.max(0, FuseGuard.chargerPowerW(charger) - r.baseW)) });
    });
    return out;
  }

  reservedImportW(now = Date.now()) {
    return this.importReservations(now).reduce((a, r) => a + r.w, 0);
  }

  reservedPhaseW(now = Date.now()) {
    const out = [0, 0, 0];
    const trust = this.trustsLearnedPhases(now);
    const limitW = this.getPhaseFuseLimitW();
    this.importReservations(now).forEach(({ charger, w }) => {
      const spec = typeof charger.fusePhases === 'function' ? charger.fusePhases(trust) : {};
      FuseGuard.perPhaseW(w, spec, limitW).forEach((x, i) => {
        out[i] += x;
      });
    });
    return out;
  }

  reserveImport(charger, w, now = Date.now()) {
    if (!(w > 0)) return;
    if (!this.importReserves) this.importReserves = new Map();
    const prev = this.importReserves.get(charger);
    const keep = prev && now < prev.untilMs;
    this.importReserves.set(charger, {
      w: (keep ? prev.w : 0) + w,
      baseW: keep ? prev.baseW : FuseGuard.chargerPowerW(charger),
      untilMs: now + FuseGuard.RESERVE_MS,
    });
  }

  yieldingBatteries(now = Date.now()) {
    let bats = [];
    try {
      bats = this.homey.drivers.getDriver('battery').getDevices();
    } catch {
      return [];
    }
    return bats.map((d) => {
      try {
        return { d, w: typeof d.fuseYieldW === 'function' ? d.fuseYieldW(now) : 0 };
      } catch {
        return { d, w: 0 };
      }
    });
  }

  getYieldingBatteryW() {
    return this.yieldingBatteries().reduce((a, b) => a + b.w, 0);
  }

  isGridPowerStale(now = Date.now()) {
    const ci = this.capabilityInstances || {};
    if (!ci.measurePowerRealtime && !ci.measurePower) return false;
    if (!this.gridPowerTm && !this.gridStaleRefTm) this.gridStaleRefTm = now;
    return FuseGuard.isStale({ tm: this.gridPowerTm || this.gridStaleRefTm, now, intervalMs: this.gridIntervalMs });
  }

  checkFuseOverload(now) {
    const gridW = this.getCapabilityValue('measure_watt_grid') || 0;
    const importW = Math.max(0, gridW);
    const limitW = this.getHardLimitW();
    const phaseW = this.getPhasePowerW(now);
    const phaseLimitW = phaseW ? this.getPhaseFuseLimitW() : null;
    const overW = limitW > 0 ? importW - limitW : -Infinity;
    const phaseOverW = phaseW ? phaseW.map((w) => w - phaseLimitW) : null;
    const over = this.fuseOverWhere({
      overW, phaseOverW, totalW: importW, limitW, phaseW, phaseLimitW,
    });
    const step = FuseGuard.overloadStep({ overW: over.w, now, overSince: this.fuseOverSince });
    if (step.overSince && !this.fuseOverSince) this.log(`[Fuse] ${over.label}`);
    this.fuseOverSince = step.overSince;
    if (over.phase && step.overSince && now - step.overSince >= FuseGuard.DISTRUST_AFTER_MS && this.trustsLearnedPhases(now)) {
      this.phaseDistrustUntil = now + FuseGuard.DISTRUST_HOLD_MS;
      this.log(`[Fuse] ${over.label} for ${Math.round((now - step.overSince) / 1000)} s: learned phases not trusted for an hour`);
    }

    const exportW = Math.max(0, -gridW);
    const exportLimitW = this.getFuseLimitW();
    const exp = this.fuseOverWhere({
      overW: exportLimitW > 0 ? exportW - exportLimitW : -Infinity,
      phaseOverW: phaseW ? phaseW.map((w) => -w - phaseLimitW) : null,
      totalW: exportW,
      limitW: exportLimitW,
      phaseW: phaseW && phaseW.map((w) => -w),
      phaseLimitW,
      kind: 'export',
    });
    const expStep = FuseGuard.overloadStep({ overW: exp.w, now, overSince: this.fuseExportSince });
    if (expStep.shed && this.fuseExportNotified !== expStep.overSince) {
      this.fuseExportNotified = expStep.overSince;
      this.log(`[Fuse] ${exp.label} for 30 s`);
      this.notifyFuse(exp.phase ? 'fuse_phase_export' : 'fuse_export', exp.tokens, now);
    }
    this.fuseExportSince = expStep.overSince;
    const logged = over.w > 0 ? over : exp;
    this.logFuse(now, {
      over: over.w > 0 || exp.w > 0, kind: over.w > 0 ? 'import' : 'export', tokens: logged.tokens,
    });

    if (!step.shed) return;
    let chargers = [];
    try {
      chargers = this.homey.drivers.getDriver('evCharger').getDevices().filter((d) => typeof d.fuseShed === 'function');
    } catch {
    }
    const overload = {
      importW, limitW, overW, phaseOverW, label: over.label, distrust: !this.trustsLearnedPhases(now),
    };
    let done = null;
    [false, true].some((uncertain) => chargers.some((d) => {
      try {
        done = d.fuseShed(now, overload, uncertain);
      } catch (err) {
        this.error('[Fuse]', err);
        done = null;
      }
      return !!done;
    }));
    const prefix = over.phase ? 'fuse_phase_import' : 'fuse_import';
    let action = 'nothing_to_cut';
    if (done) action = done.off ? 'ev_off' : 'ev_limited';
    FuseLog.markAction(this.fuseLogState(), action);
    if (done) {
      this.fuseOverSince = now;
      if (done.off) this.notifyFuse(`${prefix}_ev_off`, { ...over.tokens, charger: done.name }, now);
      else this.notifyFuse(`${prefix}_ev_limited`, { ...over.tokens, charger: done.name, power: done.capW }, now);
    } else if (this.fuseNothingToShed !== this.fuseOverSince) {
      this.fuseNothingToShed = this.fuseOverSince;
      this.log(`[Fuse] ${over.label} for ${Math.round((now - this.fuseOverSince) / 1000)} s: no EV charger to cut`);
      this.notifyFuse(prefix, over.tokens, now);
    }
  }

  fuseLogState() {
    if (!this.fuseLog) this.fuseLog = FuseLog.createState(this.getStoreValue('fuseLog') || {});
    return this.fuseLog;
  }

  logFuse(now, { over, kind, tokens }) {
    const state = this.fuseLogState();
    if (FuseLog.rollDay(state, now, () => TimeHelpers.nextLocalTime('00:00', this.timeZone || this.homey.clock.getTimezone(), now))) {
      this.saveFuseLog(now).catch(this.error);
    }
    const closed = FuseLog.step(state, {
      now,
      over,
      kind,
      phase: tokens.phase,
      totalW: tokens[kind],
      limitW: tokens.limit,
      batteryW: this.getCapabilityValue('measure_watt_battery'),
      evW: this.getCapabilityValue('measure_watt_evcharger'),
    });
    if (closed) {
      this.log(`[Fuse] ${closed.kind} ${closed.phase || ''} ${closed.durS} s above ${closed.limitW} W, peak ${closed.peakW} W, `
        + `battery ${closed.batFromW} → ${closed.batToW} W, EV ${closed.evFromW} → ${closed.evToW} W${closed.action ? `, ${closed.action}` : ''}`);
      this.saveFuseLog(now).catch(this.error);
    } else if (over && now - (this.fuseSecondsTm || 0) >= 10 * 1000) {
      this.fuseSecondsTm = now;
      this.setCapability('meter_fuse_seconds', FuseLog.daySeconds(state)).catch(this.error);
    }
  }

  async saveFuseLog(now = Date.now()) {
    const state = this.fuseLogState();
    this.fuseSecondsTm = now;
    await this.setCapability('meter_fuse_seconds', FuseLog.daySeconds(state));
    await this.setStoreValue('fuseLog', FuseLog.persisted(state));
    await this.updateFuseStatus(now);
  }

  async updateFuseStatus(now = Date.now()) {
    const { last, count, longest } = FuseLog.summary(this.fuseLogState(), now);
    const tz = this.timeZone || this.homey.clock.getTimezone();
    const lang = this.homey.i18n.getLanguage();
    const when = (ms) => new Date(ms).toLocaleString(lang, {
      timeZone: tz, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
    });
    const w = (v) => (typeof v === 'number' ? String(v) : '-');
    const lastText = last ? this.homey.__(`fuse_log.last_${last.kind}`, {
      time: when(last.start), duration: last.durS, peak: last.peakW, limit: last.limitW, phase: last.phase ? ` ${last.phase}` : '',
    }) : this.homey.__('fuse_log.none');
    let response = '-';
    if (last) {
      const parts = [];
      if (last.batFromW !== null || last.batToW !== null) parts.push(this.homey.__('fuse_log.battery', { from: w(last.batFromW), to: w(last.batToW) }));
      if (last.evFromW > 0 || last.action === 'ev_off' || last.action === 'ev_limited') {
        parts.push(this.homey.__('fuse_log.ev', { from: w(last.evFromW), to: w(last.evToW) }));
      }
      response = parts.join(', ') || '-';
    }
    const recent = count ? this.homey.__('fuse_log.recent', { count, longest: longest.durS }) : this.homey.__('fuse_log.none');
    const out = { fuse_last: lastText, fuse_response: response, fuse_recent: recent };
    const cur = this.getSettings();
    const changed = Object.fromEntries(Object.entries(out).filter(([k, v]) => cur[k] !== v));
    if (Object.keys(changed).length) await this.setSettings(changed);
  }

  fuseOverWhere({
    overW, phaseOverW, totalW, limitW, phaseW, phaseLimitW, kind = 'import',
  }) {
    const i = phaseOverW ? phaseOverW.indexOf(Math.max(...phaseOverW)) : -1;
    if (i < 0 || overW > 0 || !(phaseOverW[i] > overW)) {
      return {
        w: overW,
        label: `${kind} ${Math.round(totalW)} W above ${limitW} W`,
        tokens: { [kind]: Math.round(totalW), limit: limitW },
      };
    }
    const phase = `L${i + 1}`;
    return {
      w: phaseOverW[i],
      phase,
      label: `${kind} ${phase} ${Math.round(phaseW[i])} W above ${phaseLimitW} W`,
      tokens: { phase, [kind]: Math.round(phaseW[i]), limit: phaseLimitW },
    };
  }

  notifyFuse(key, tokens, now) {
    if (!this.fuseNotifyTm) this.fuseNotifyTm = {};
    if (this.fuseNotifyTm[key] && now - this.fuseNotifyTm[key] < FuseGuard.NOTIFY_MS) return;
    this.fuseNotifyTm[key] = now;
    const t = Object.fromEntries(Object.entries(tokens).map(([k, v]) => [k, String(v)]));
    this.homey.notifications.createNotification({ excerpt: this.homey.__(key, t) }).catch(this.error);
  }

  getImportHeadroomW({ tariff = true, hard = true } = {}) {
    const importW = Math.max(0, this.getCapabilityValue('measure_watt_grid') || 0);
    const limits = [];
    const p = this.peakProjection;
    if (tariff && PeakTariff.isActive(this.peakConfig) && p && typeof p.tariffHeadroomW === 'number') limits.push(p.tariffHeadroomW);
    const hardW = hard ? this.getHardLimitW() : 0;
    if (hardW > 0) limits.push(hardW - FuseGuard.CONTROL_RESERVE_W - this.reservedImportW() - importW);
    return limits.length ? Math.round(Math.min(...limits)) : null;
  }

  getExpectedDailyPeakW() {
    const nowMs = Date.now();
    if (this.expectedDailyPeak && nowMs - this.expectedDailyPeak.tm < 60 * 60 * 1000) return this.expectedDailyPeak.w;
    let w = 0;
    try {
      const tz = this.timeZone || this.homey.clock.getTimezone();
      const startMs = MeterHelpers.startOfBlock(nowMs, this.peakConfig.windowMin, tz);
      const net = this.getNetForecast(startMs, this.startOfNextMonthMs(nowMs, tz)).netNoBattery;
      const dayMax = {};
      this.eachForecastWindow(net, startMs, tz, ({ avgW, weight, local }) => {
        if (weight <= 0) return;
        const day = PeakTariff.dayKeyOf(local);
        dayMax[day] = Math.max(dayMax[day] || 0, avgW * weight);
      });
      const days = Object.values(dayMax).sort((a, b) => a - b);
      if (days.length) w = Math.round(days[Math.floor(days.length / 2)]);
    } catch (err) {
      this.error(err);
    }
    this.expectedDailyPeak = { tm: nowMs, w };
    return w;
  }

  startOfNextMonthMs(nowMs, tz) {
    const nowLocal = TimeHelpers.toLocalDate(new Date(nowMs), tz);
    return TimeHelpers.getLocalMidnightUTC(new Date(Date.UTC(nowLocal.getFullYear(), nowLocal.getMonth() + 1, 1, 12)), tz).getTime();
  }

  eachForecastWindow(net, startMs, tz, fn) {
    const cfg = this.peakConfig;
    const perWindow = cfg.windowMin / 15;
    for (let i = 0; i + perWindow <= net.length; i += perWindow) {
      const t = startMs + (i * 15 * 60 * 1000);
      const local = TimeHelpers.toLocalDate(new Date(t), tz);
      const avgW = net.slice(i, i + perWindow).reduce((a, v) => a + Math.max(0, v), 0) / perWindow;
      fn({
        t, avgW, weight: PeakTariff.weightAt(cfg, local), local,
      });
    }
  }

  windowAllowanceW(limitW, nowMs) {
    const slotMs = this.getPeakLoadIntervalMinutes() * 60 * 1000;
    const remainingH = Math.max(1 / 60, (this.peakLoad.slotStart + slotMs - nowMs) / 3600000);
    return (((limitW * slotMs) / 3600000) - (this.peakLoad.importKwhInSlot * 1000)) / remainingH;
  }

  getPeakLimitSeries(startMs, endMs) {
    const cfg = this.peakConfig;
    const tz = this.timeZone || this.homey.clock.getTimezone();
    const nowMs = Date.now();
    const running = this.peakLoad ? this.peakLoad.slotStart : null;
    const slots = [];
    let windowStart = null;
    let state = null;
    let limitW = null;
    for (let t = startMs; t < endMs; t += 15 * 60 * 1000) {
      const ws = MeterHelpers.startOfBlock(t, cfg.windowMin, tz);
      if (ws !== windowStart) {
        windowStart = ws;
        state = this.getPeakState(ws);
        limitW = ws === running && Number.isFinite(state.limitW)
          ? Math.max(0, Math.round(this.windowAllowanceW(state.limitW, nowMs))) : state.limitW;
      }
      slots.push({ limitW, penaltyPerKw: state.penaltyPerKw, stepJump: state.stepJump });
    }
    return {
      active: PeakTariff.isActive(cfg), windowMin: cfg.windowMin, hardLimitW: this.getHardLimitW(), exportLimitW: this.getFuseLimitW(), exportCapW: this.getMaxExportW(), slots,
    };
  }

  async updatePeakProjection(reading) {
    if (!this.peakLoad || this.peakLoad.slotStart === null) return;
    const slotMs = this.getPeakLoadIntervalMinutes() * 60 * 1000;
    const slotH = slotMs / 3600000;
    const nowMs = new Date(reading.meterTm).getTime();
    const remainingH = Math.max(0, (this.peakLoad.slotStart + slotMs - nowMs) / 3600000);
    const energyWh = this.peakLoad.importKwhInSlot * 1000;
    const importW = Math.max(0, this.getCapabilityValue('measure_watt_grid') || 0);
    const projectedW = Math.round((energyWh + (importW * remainingH)) / slotH);
    const { limitW } = this.getPeakState(this.peakLoad.slotStart);
    const monthPeakW = limitW === Infinity ? null : limitW;
    let headroomW = null;
    if (monthPeakW !== null) headroomW = Math.round(this.windowAllowanceW(monthPeakW, nowMs) - importW);
    const tariffHeadroomW = headroomW;
    if (this.peakConfig.hardLimitW > 0) {
      const hardHeadroomW = Math.round(this.getHardLimitW() - importW);
      headroomW = headroomW === null ? hardHeadroomW : Math.min(headroomW, hardHeadroomW);
    }
    const newSlot = !this.peakProjection || this.peakProjection.slotStart !== this.peakLoad.slotStart;
    this.peakProjection = {
      slotStart: this.peakLoad.slotStart, projectedW, monthPeakW, headroomW, tariffHeadroomW,
    };
    if (newSlot || !this.peakProjectionWriteTm || Math.abs(nowMs - this.peakProjectionWriteTm) >= 10000) {
      this.peakProjectionWriteTm = nowMs;
      await this.setCapability('measure_watt_peak.projected', projectedW).catch(this.error);
      await this.setCapability('measure_watt_peak.headroom', headroomW).catch(this.error);
    }

    if (monthPeakW !== null && projectedW > monthPeakW && this.peakExceededSlot !== this.peakLoad.slotStart) {
      this.peakExceededSlot = this.peakLoad.slotStart;
      await this.setStoreValue('peakExceededSlot', this.peakExceededSlot).catch(this.error);
      await this.flows.triggerPeakProjectedExceeded(projectedW, monthPeakW).catch(this.error);
    }
  }

  getExpectedPeak() {
    const tz = this.timeZone || this.homey.clock.getTimezone();
    const { windowMin } = this.peakConfig;
    const nowMs = Date.now();
    const startMs = MeterHelpers.startOfBlock(nowMs, windowMin, tz) + (windowMin * 60 * 1000);
    const tomorrowEnd = TimeHelpers.getUTCPeriods(tz).tomorrowEnd.getTime();
    const endMs = Math.min(tomorrowEnd, this.startOfNextMonthMs(nowMs, tz));
    let best = null;
    if (endMs > startMs) {
      this.eachForecastWindow(this.getNetForecast(startMs, endMs).netPlanned, startMs, tz, ({ t, avgW, weight }) => {
        const weighted = avgW * weight;
        if (!best || weighted > best.weighted) best = { w: Math.round(avgW), weighted, t };
      });
    }
    return best
      ? { expectedPeakW: best.w, expectedPeakTime: new Date(best.t).toISOString(), expectedPeakTm: best.t }
      : { expectedPeakW: null, expectedPeakTime: null, expectedPeakTm: null };
  }

  getPeakForecast() {
    const p = this.peakProjection || {};
    const now = this.getPeakState();
    let { monthPeakW } = p;
    if (monthPeakW === undefined) monthPeakW = now.limitW === Infinity ? null : now.limitW;
    const { expectedPeakW, expectedPeakTime, expectedPeakTm } = this.getExpectedPeak();
    const atPeak = expectedPeakTm !== null ? this.getPeakState(expectedPeakTm) : null;
    return {
      monthPeakW,
      billedW: PeakTariff.billedW(this.peakHistory, this.peakConfig,
        PeakTariff.monthKeyOf(TimeHelpers.toLocalDate(new Date(), this.timeZone || this.homey.clock.getTimezone()))),
      projectedSlotW: p.projectedW !== undefined ? p.projectedW : null,
      headroomW: p.headroomW !== undefined ? p.headroomW : null,
      expectedPeakW,
      expectedPeakTime,
      newPeakExpected: !!atPeak && atPeak.limitW !== null && expectedPeakW > atPeak.limitW,
    };
  }

  async checkPeakMax(prefix, day, month, year, avgW, reading) {
    let changed = false;
    if (day.day !== null && (day.day !== reading.day || day.month !== reading.month)) {
      day.max = null; changed = true;
    }
    if (month.month !== null && (month.month !== reading.month || month.year !== reading.year)) {
      month.max = null; changed = true;
    }
    if (year.year !== null && year.year !== reading.year) {
      year.max = null; changed = true;
    }
    day.day = reading.day; day.month = reading.month;
    month.month = reading.month; month.year = reading.year;
    year.year = reading.year;

    if (day.max === null || avgW > day.max) {
      day.max = avgW; changed = true;
    }
    if (month.max === null || avgW > month.max) {
      month.max = avgW; changed = true;
    }
    if (year.max === null || avgW > year.max) {
      year.max = avgW; changed = true;
    }

    if (changed) {
      await this.setCapability(`${prefix}.day`, day.max).catch((err) => this.error(err));
      await this.setCapability(`${prefix}.month`, month.max).catch((err) => this.error(err));
      await this.setCapability(`${prefix}.year`, year.max).catch((err) => this.error(err));
    }
  }

  async computeFixedBlockDeltaMoney(deltaImport, deltaExport, now) {
    const blockMinutes = this.getDirectionalBlockMinutes();
    const currentBlockStart = MeterHelpers.startOfBlock(now, blockMinutes, this.timeZone);
    const freshBlock = () => ({
      blockStartTm: currentBlockStart,
      importAccum: 0,
      exportAccum: 0,
      blockTariff: {
        tariff: this.tariffHistory.current,
        exportTariff: typeof this.tariffHistory.currentExport === 'number' ? this.tariffHistory.currentExport : this.tariffHistory.current,
      },
    });
    if (!this.directionalBlockState) this.directionalBlockState = freshBlock();

    let deltaMoney = 0;
    if (currentBlockStart > this.directionalBlockState.blockStartTm) {
      const net = this.directionalBlockState.importAccum - this.directionalBlockState.exportAccum;
      const netImport = net > 0 ? net : 0;
      const netExport = net < 0 ? -net : 0;
      const { tariff: closingTariff, exportTariff: closingExportTariff } = this.directionalBlockState.blockTariff;
      deltaMoney = (netImport * closingTariff) - (netExport * closingExportTariff);
      this.directionalBlockState = freshBlock();
    }
    this.directionalBlockState.importAccum += Math.max(0, deltaImport);
    this.directionalBlockState.exportAccum += Math.max(0, deltaExport);
    this.markStoreDirty('directionalBlockState');
    return deltaMoney;
  }

  async startForecastLoop() {
    if (this.forecastTimeout) this.homey.clearTimeout(this.forecastTimeout);
    this.forecastEpoch = (this.forecastEpoch || 0) + 1;
    const epoch = this.forecastEpoch;
    let firstRun = true;
    const loop = async () => {
      if (this.isDestroyed || epoch !== this.forecastEpoch) return;
      try {
        if (!firstRun) {
          const now = new Date();
          const localNow = TimeHelpers.toLocalDate(now, this.timeZone);
          if (localNow.getHours() === 2) {
            const lastRun = new Date(this.lastAutoRetrainLoad);
            const isSameDay = lastRun.getDate() === localNow.getDate() && lastRun.getMonth() === localNow.getMonth() && lastRun.getFullYear() === localNow.getFullYear();

            if (!isSameDay) {
              this.log('Running automatic nightly load model retraining...');
              await this.retrainLoadModel(false);
              this.lastAutoRetrainLoad = now.getTime();
              await this.setStoreValue('lastAutoRetrainLoad', this.lastAutoRetrainLoad);
            }
          }
        }
      } catch (err) {
        this.error('Load forecast loop failed:', err);
      } finally {
        firstRun = false;
        if (!this.isDestroyed && epoch === this.forecastEpoch) {
          this.forecastTimeout = this.homey.setTimeout(() => {
            loop().catch(this.error);
          }, 60 * 60 * 1000);
        }
      }
    };
    await loop();
  }

  async startLearningLoop() {
    if (this.learningTimeout) this.homey.clearTimeout(this.learningTimeout);
    this.learningEpoch = (this.learningEpoch || 0) + 1;
    const epoch = this.learningEpoch;
    const loop = async () => {
      if (this.isDestroyed || epoch !== this.learningEpoch) return;
      try {
        if (!this.retrainingLoad) {
          const updated = await this.updateLearning();
          const now = new Date();
          const is15mBoundary = (now.getMinutes() % 15 === 0);
          if (updated || is15mBoundary || !this.chartNetToday) {
            await this.updateForecastDisplay(updated);
          }
        }
      } catch (err) {
        this.error('Load learning update failed:', err);
      } finally {
        if (!this.isDestroyed && epoch === this.learningEpoch) {
          const now = new Date();
          const nextSlot = new Date(now);
          nextSlot.setMinutes(now.getMinutes() + 1, 0, 0);
          let delay = nextSlot - now;
          if (delay < 1000) delay += 60 * 1000;
          this.learningTimeout = this.homey.setTimeout(() => {
            loop().catch(this.error);
          }, delay);
        }
      }
    };
    await loop();
  }

  async updateLearning() {
    let updated = false;
    const now = new Date();
    const currentTimestamp = now.getTime();

    const rawPower = this.getCapabilityValue('measure_watt_home');
    const currentEnergy = this.getCapabilityValue('meter_power_hidden.home');

    const { smoothedPower, newEnergyState } = LoadForecastStrategy.calculateSmoothedPower({
      currentPower: rawPower,
      currentEnergy,
      lastEnergyState: this.lastEnergyState,
      currentTimestamp,
    });
    this.lastEnergyState = newEnergyState;
    const currentPower = smoothedPower;

    if (typeof currentPower !== 'number' || Number.isNaN(currentPower) || currentPower < 0) {
      return updated;
    }

    const details = LoadForecastStrategy.getLocalTimeDetails(now, this.timeZone);
    const currentSlotIndex = details.slotIndex;

    const bucketResult = LoadForecastStrategy.processBucket({
      bucket: this.learningBucket,
      currentSlotIndex,
      currentTimestamp,
      currentPower,
      currentEnergy,
    });

    this.learningBucket = bucketResult.bucket;

    if (bucketResult.finishedBucket) {
      if (bucketResult.finishedBucket.log) this.log(bucketResult.finishedBucket.log);
      await this.recordForecastError(bucketResult.finishedBucket).catch(this.error);

      const { startTime, durationMs } = bucketResult.finishedBucket;
      if (LoadForecastStrategy.getPlannedPower(this.plannedLoads, startTime, startTime + durationMs) > 0) return updated;
      let appliancesW = 0;
      for (const dev of this.getApplianceDevices().filter((d) => d.initReady)) {
        const w = dev.getAvgPower(startTime, startTime + durationMs);
        if (w === null) return updated;
        appliancesW += w;
      }
      const result = LoadForecastStrategy.getStrategy({
        currentPower: Math.max(0, bucketResult.finishedBucket.avgPower - appliancesW),
        weeklyProfile: this.weeklyProfile,
        timestamp: new Date(bucketResult.finishedBucket.startTime),
        timezone: this.timeZone,
        alpha: 0.1,
      });

      if (result.updated) {
        this.weeklyProfile = result.weeklyProfile;
        await this.setStoreValue('weeklyProfile', this.weeklyProfile);
        this.log(result.log);
        updated = true;
      }
    }
    return updated;
  }

  async recordForecastError(finishedBucket) {
    if (!finishedBucket || finishedBucket.durationMs < 10 * 60 * 1000) return;
    const { dayOfWeek, slotIndex } = LoadForecastStrategy.getLocalTimeDetails(finishedBucket.startTime, this.timeZone);
    const learned = this.weeklyProfile && this.weeklyProfile[dayOfWeek] ? this.weeklyProfile[dayOfWeek][slotIndex] : null;
    if (!learned) return;
    const { startTime, durationMs } = finishedBucket;
    const slotStart = TimeHelpers.startOfLocalBlock(startTime, 15, this.timeZone);
    const recorded = this.netForecastHistory.find((e) => e.time === slotStart && typeof e.load === 'number');
    this.forecastErrors = LoadForecastStrategy.recordForecastError(this.forecastErrors, {
      time: startTime,
      predicted: recorded ? recorded.load
        : learned + LoadForecastStrategy.getPlannedPower(this.plannedLoads, startTime, startTime + durationMs),
      actual: finishedBucket.avgPower,
    });
    this.fileStore.set('forecastErrors', this.forecastErrors);
    const hourClosed = new Date(finishedBucket.startTime).getUTCMinutes() >= 45;
    if (hourClosed) await this.updateForecastAccuracyStatus();
  }

  getNetForecast(startMs, endMs) {
    const load = this.getHomeLoadSeries(startMs, endMs);
    const sumSeries = (driverId, getSeries) => this.sumDriverSeries(driverId, load.length, getSeries);
    const solar = sumSeries('solar', (dev) => (dev.getForecastSeries ? dev.getForecastSeries(startMs, endMs) : null));
    const battery = sumSeries('battery', (dev) => (dev.getPlannedPowerSeries ? dev.getPlannedPowerSeries(startMs, endMs) : null));
    const ev = sumSeries('evCharger', (dev) => (dev.getPlannedPowerSeries && !(dev.presence && dev.presence.noResponse)
      ? dev.getPlannedPowerSeries(startMs, endMs) : null));
    const netNoBattery = load.map((l, i) => Math.round(l - solar[i] + ev[i]));
    const netPlanned = netNoBattery.map((n, i) => Math.round(n + battery[i]));
    return {
      load, solar, battery, ev, netNoBattery, netPlanned,
    };
  }

  async addPlannedLoad(day, time, durationMin, power) {
    const startOfToday = TimeHelpers.getLocalMidnightUTC(new Date(), this.timeZone);
    const dayStart = day === 'tomorrow'
      ? TimeHelpers.getLocalMidnightUTC(new Date(startOfToday.getTime() + 26 * 60 * 60 * 1000), this.timeZone)
      : startOfToday;
    const from = TimeHelpers.localTimeToUTC(dayStart, time, this.timeZone).getTime();
    const to = from + Math.round(durationMin) * 60 * 1000;
    this.plannedLoads = LoadForecastStrategy.addPlannedLoad(this.plannedLoads, { from, to, power });
    await this.setStoreValue('plannedLoads', this.plannedLoads);
    this.log(`Planned load ${Math.round(power)}W ${day} ${time} for ${durationMin} min`);
    await this.updateForecastDisplay(true);
  }

  sumDriverSeries(driverId, length, getSeries) {
    const total = new Array(length).fill(0);
    let driver = null;
    try {
      driver = this.homey.drivers.getDriver(driverId);
    } catch {
      return total;
    }
    driver.getDevices().forEach((dev) => {
      let series;
      try {
        series = getSeries(dev);
      } catch (err) {
        this.error(err);
        return;
      }
      if (!Array.isArray(series)) return;
      series.forEach((v, i) => {
        if (i < total.length && typeof v === 'number') total[i] += v;
      });
    });
    return total;
  }

  getApplianceDevices() {
    const devices = (id) => {
      try {
        return this.homey.drivers.getDriver(id).getDevices();
      } catch {
        return [];
      }
    };
    return ['power', 'appliance'].flatMap(devices)
      .filter((dev) => typeof dev.isApplianceReady === 'function' && dev.isApplianceReady());
  }

  getApplianceSeries(startMs, endMs) {
    const length = Math.max(0, Math.ceil((endMs - startMs) / (15 * 60 * 1000)));
    const series = (dev) => (dev.isApplianceReady && dev.isApplianceReady() ? dev.getForecastSeries(startMs, endMs) : null);
    const power = this.sumDriverSeries('power', length, series);
    return this.sumDriverSeries('appliance', length, series).map((v, i) => v + (power[i] || 0));
  }

  getHomeLoadSeries(startMs, endMs) {
    const appliances = this.getApplianceSeries(startMs, endMs);
    return LoadForecastStrategy.getLoadSeries(this.weeklyProfile, startMs, endMs, this.timeZone, this.plannedLoads)
      .map((v, i) => v + (appliances[i] || 0));
  }

  getForecastAccuracy() {
    if (!this.forecastAccuracyCache || this.forecastAccuracyCache.errors !== this.forecastErrors) {
      this.forecastAccuracyCache = {
        errors: this.forecastErrors,
        summary: LoadForecastStrategy.summarizeForecastErrors(this.forecastErrors, this.timeZone),
      };
    }
    return this.forecastAccuracyCache.summary;
  }

  async updateForecastAccuracyStatus() {
    const acc = this.getForecastAccuracy();
    const days = (acc.samples || 0) / 96;
    const text = (acc.samples && days >= 1)
      ? this.homey.__('load_forecast_accuracy', {
        mae: acc.maeW, pct: acc.maePct === null ? '-' : acc.maePct, bias: acc.biasW, days: days.toFixed(1),
      })
      : this.homey.__('load_forecast_accuracy_collecting');
    await this.setSettings({ forecast_accuracy: text });
  }

  onChargePlanUpdated(from = null) {
    if (this.isDestroyed) return;
    LoadSpread.urgentFrom(from, this);
    if (this.planUpdateTimeout) this.homey.clearTimeout(this.planUpdateTimeout);
    this.planUpdateTimeout = this.homey.setTimeout(() => {
      this.planUpdateTimeout = null;
      if (this.isDestroyed || !this.weeklyProfile) return;
      this.updateForecastDisplay(false, true).catch(this.error);
    }, 10 * 1000);
  }

  async updateForecastDisplay(updated = false, plansChanged = false) {
    const now = new Date();
    const slotMs = 15 * 60 * 1000;
    const dayStartMs = TimeHelpers.getLocalMidnightUTC(now, this.timeZone).getTime();
    const appliances = this.getApplianceSeries(dayStartMs, dayStartMs + 50 * 60 * 60 * 1000);
    const forecast = LoadForecastStrategy.calculateForecast({
      weeklyProfile: this.weeklyProfile,
      timestamp: now,
      timezone: this.timeZone,
      plannedLoads: this.plannedLoads,
      extraAt: (t) => appliances[Math.round((t - dayStartMs) / slotMs)] || 0,
    });

    await this.setCapabilityValue('measure_watt_forecast.h0', forecast.expectedPower).catch(this.error);
    await this.setCapabilityValue('measure_watt_forecast.m15', forecast.forecastM15).catch(this.error);
    await this.setCapabilityValue('measure_watt_forecast.m30', forecast.forecastM30).catch(this.error);
    await this.setCapabilityValue('measure_watt_forecast.m45', forecast.forecastM45).catch(this.error);
    await this.setCapabilityValue('measure_watt_forecast.h1', forecast.forecastH1).catch(this.error);
    await this.setCapabilityValue('measure_watt_forecast.h2', forecast.forecastH2).catch(this.error);
    await this.setCapabilityValue('measure_watt_forecast.h3', forecast.forecastH3).catch(this.error);

    await this.setCapabilityValue('meter_kwh_forecast.h0', forecast.forecastH0Kwh).catch(this.error);
    await this.setCapabilityValue('meter_kwh_forecast.this_day', forecast.totalTodayKwh).catch(this.error);
    await this.setCapabilityValue('meter_kwh_forecast.tomorrow', forecast.totalTomorrowKwh).catch(this.error);
    await this.setCapabilityValue('measure_watt_forecast.tomorrow_peak', forecast.tomorrowPeakW).catch(this.error);

    const slotStartMs = now.getTime() - (now.getTime() % (15 * 60 * 1000));
    const next = this.getNetForecast(slotStartMs, slotStartMs + 75 * 60 * 1000);
    const netNext = next.netPlanned;
    const lastNet = this.netForecastHistory[this.netForecastHistory.length - 1];
    if (!lastNet || lastNet.time !== slotStartMs) {
      this.netForecastHistory.push({ time: slotStartMs, net: netNext[0], load: next.load[0] });
      if (this.netForecastHistory.length > 200) this.netForecastHistory.shift();
      this.fileStore.set('netForecastHistory', this.netForecastHistory);
    }
    await this.setCapabilityValue('measure_watt_forecast.net_h0', netNext[0]).catch(this.error);
    await this.setCapabilityValue('measure_watt_forecast.net_h1', netNext[4]).catch(this.error);

    const { slotIndex: currentSlot } = LoadForecastStrategy.getLocalTimeDetails(now, this.timeZone);

    const { timeZone } = this;
    const getLocalMidnightUTC = (d) => TimeHelpers.getLocalMidnightUTC(d, timeZone);

    const startOfToday = getLocalMidnightUTC(now);
    const startOfTomorrow = getLocalMidnightUTC(new Date(startOfToday.getTime() + 26 * 60 * 60 * 1000));
    const endOfToday = startOfTomorrow;
    const endOfTomorrow = getLocalMidnightUTC(new Date(startOfTomorrow.getTime() + 26 * 60 * 60 * 1000));
    const startOfYesterday = getLocalMidnightUTC(new Date(startOfToday.getTime() - 60 * 60 * 1000));
    const endOfYesterday = startOfToday;

    const flags = { updated, plansChanged, quarter: now.getMinutes() % 15 === 0 };
    await LoadSpread.run(this, 'forecastCharts', async ({ updated: modelUpdated, plansChanged: plansMoved, quarter }) => {
      const recordedNet = new Map(this.netForecastHistory.map((e) => [e.time, e.net]));
      const gridOpts = (startMs, endMs) => ({
        forecast: this.getNetForecast(startMs, endMs).netPlanned.map((v, i) => {
          const t = startMs + (i * 15 * 60 * 1000);
          if (t >= slotStartMs) return v;
          return recordedNet.has(t) ? recordedNet.get(t) : null;
        }),
        realKey: 'grid',
        signed: true,
      });
      if (modelUpdated || plansMoved || quarter || !this.chartNetToday) {
        const chart = await getGridForecastChart(null, startOfToday, endOfToday, 'Grid Today', this.powerHistory, this.timeZone, true, gridOpts(startOfToday.getTime(), endOfToday.getTime()));
        if (chart) {
          this.chartNetToday = chart;
          await this.netTodayImage.update().catch(this.error);
        }
      }
      if (modelUpdated || plansMoved || quarter || !this.chartNetTomorrow) {
        const chart = await getGridForecastChart(null, startOfTomorrow, endOfTomorrow, 'Grid Tomorrow', [], this.timeZone, false, gridOpts(startOfTomorrow.getTime(), endOfTomorrow.getTime()));
        if (chart) {
          this.chartNetTomorrow = chart;
          await this.netTomorrowImage.update().catch(this.error);
        }
      }
      if (modelUpdated || !this.chartNetYesterday) {
        const opts = gridOpts(startOfYesterday.getTime(), endOfYesterday.getTime());
        const chart = await getGridForecastChart(null, startOfYesterday, endOfYesterday, 'Grid Yesterday', this.powerHistory, this.timeZone, false, opts);
        if (chart) {
          this.chartNetYesterday = chart;
          await this.netYesterdayImage.update().catch(this.error);
        }
      }

      if (modelUpdated || !this.chartGridWeekly) {
        const chartWeekly = await getGridWeeklyChart(this.weeklyProfile, 'Weekly Baseline Profile');
        if (chartWeekly) {
          this.chartGridWeekly = chartWeekly;
          await this.gridWeeklyImage.update().catch(this.error);
        }
      }
    }, flags);

    if (updated || this.lastTriggerSlot !== currentSlot) {
      this.lastTriggerSlot = currentSlot;
      await this.flows.triggerForecastUpdated().catch((err) => this.error('Error triggering load forecast updated flows', err));
    }
  }

  async retrainLoadModel(fromScratch = false, attempt = 0) {
    if (this.retrainingLoad) {
      TrainRetry.busy(this, 'home load', fromScratch);
      this.log('Already retraining load model, skipping...');
      return;
    }
    this.retrainingLoad = true;
    const scratch = TrainRetry.begin(this, 'home load', fromScratch);
    let failed = true;
    let trained = false;
    this.log(`Starting load model retraining... (Mode: ${scratch ? 'From Scratch' : 'Blend'})`);

    try {
      let api;
      try {
        api = this.homey.app.api;
      } catch { }
      if (!api) throw new Error('Homey API not ready');
      api = InsightsHistory.tracked(api);

      let broken = false;
      const powerEntries = await this.reconstructHomePowerHistory(api, null, null, null, true).catch((err) => {
        this.error('History reconstruction failed:', err);
        broken = true;
        return [];
      });
      failed = broken || api.failed > 0;

      if (powerEntries.length === 0) {
        this.log('[retrainLoadModel] History reconstruction yielded no data. '
          + 'The forecaster will learn dynamically. Initializing weekly profile with default baseline.');
        if (!this.weeklyProfile) {
          this.weeklyProfile = LoadForecastStrategy.initializeProfile();
          await this.setStoreValue('weeklyProfile', this.weeklyProfile);
        }
        await this.updateForecastDisplay();
        return;
      }

      const trainingProfile = scratch ? LoadForecastStrategy.initializeProfile() : this.weeklyProfile;

      const result = LoadForecastStrategy.processHistoricData({
        powerEntries,
        currentWeeklyProfile: trainingProfile,
        timezone: this.timeZone,
        logger: (msg) => this.log(msg),
        maxPowerW: this.getHomePowerCeilingW(),
        plannedLoads: this.plannedLoads,
        minSamples: scratch ? 1 : 2,
      });

      if (result.updated) {
        this.weeklyProfile = result.weeklyProfile;
        trained = true;
        await this.setStoreValue('weeklyProfile', this.weeklyProfile);
        await this.updateForecastDisplay(true);
        this.log('Retraining load model finished successfully.');
      } else {
        this.log('Retraining load model produced no updates.');
        await this.updateForecastDisplay(true);
      }

    } catch (err) {
      this.error('Retraining load model failed:', err);
    } finally {
      this.retrainingLoad = false;
      TrainRetry.finish(this, 'home load', {
        attempt, scratch, failed, trained,
      }, (again, n) => this.retrainLoadModel(again, n));
    }
  }

  async populatePowerHistory() {
    try {
      const now = new Date();
      const nowMs = now.getTime();

      if (!Array.isArray(this.powerHistory)) this.powerHistory = [];
      const preStartupHistory = this.powerHistory.filter((e) => e.time < (this.startupTime || 0));
      const hasData = preStartupHistory.length > 24 && preStartupHistory[0].time < (nowMs - 40 * 60 * 60 * 1000);
      const hasRecent = preStartupHistory.length > 0 && preStartupHistory[preStartupHistory.length - 1].time > (nowMs - 6 * 60 * 60 * 1000);
      const hasGrid = preStartupHistory.some((e) => typeof e.grid === 'number');

      if (hasData && hasRecent && hasGrid) {
        return;
      }

      this.log('Populating power history from Insights...');

      let api;
      try {
        api = this.homey.app.api;
      } catch { }
      if (!api) {
        this.log('Homey API not ready');
        return;
      }

      const powerEntries = await this.reconstructHomePowerHistory(api, null, null, 'yesterday').catch((err) => {
        this.error('History reconstruction failed:', err);
        return [];
      });

      if (powerEntries.length > 0) {
        const ceilingW = this.getHomePowerCeilingW();
        const roundTo5Min = (t) => Math.round(t / (5 * 60 * 1000)) * (5 * 60 * 1000);
        const historyMapped = powerEntries
          .map((e) => {
            const time = roundTo5Min(new Date(e.t).getTime());
            let power = 0;
            if (typeof e.v === 'number') power = Math.round(e.v);
            else if (typeof e.y === 'number') power = Math.round(e.y);
            return { time, power, grid: typeof e.grid === 'number' ? e.grid : null };
          })
          .filter((e) => e.power >= 0 && e.power <= ceilingW);

        if (!Array.isArray(this.powerHistory)) this.powerHistory = [];
        const existingMap = new Map(this.powerHistory.map((e) => [roundTo5Min(e.time), e]));
        historyMapped.forEach((entry) => {
          existingMap.set(entry.time, entry);
        });

        this.powerHistory = Array.from(existingMap.values());
        this.powerHistory.sort((a, b) => a.time - b.time);
        if (this.powerHistory.length > 576) this.powerHistory = this.powerHistory.slice(-576);
        this.fileStore.set('powerHistory', this.powerHistory);
        this.lastPowerHistorySaveTm = Date.now();
        this.log(`Merged ${historyMapped.length} historical entries into powerHistory. Total length: ${this.powerHistory.length}`);
        await this.updateForecastDisplay(true);
      }
    } catch (err) {
      this.error('Error populating power history:', err);
    }
  }

  async reconstructHomePowerHistory(api, customStart = null, customEnd = null, customResolution = null, withoutAppliances = false) {
    const endDate = customEnd || new Date();
    const startDate = customStart || (() => {
      const d = new Date();
      d.setDate(d.getDate() - 14);
      return d;
    })();
    let resolution = customResolution;
    const fetchEntries = async (logId) => {
      if (resolution) {
        return api.insights.getLogEntries({
          id: logId, start: startDate.toISOString(), end: endDate.toISOString(), resolution,
        }).catch(() => null);
      }
      let data = null;
      for (const res of ['last14Days', 'last7Days']) {
        data = await api.insights.getLogEntries({
          id: logId, start: startDate.toISOString(), end: endDate.toISOString(), resolution: res,
        }).catch(() => null);
        if (data && data.values && data.values.length && InsightsHistory.stepOf(data) <= InsightsHistory.HOUR_MS) {
          resolution = res;
          this.log(`[Grid] Home power history from Insights '${res}' (hourly)`);
          return data;
        }
      }
      return null;
    };

    const getLogEntriesForDevice = async (deviceId, endings) => {
      const deviceLogs = await InsightsHistory.deviceLogs(api, deviceId, endings.map((ending) => ending.replace(/^:/, '')));

      const matchingLogsMap = new Map();

      deviceLogs.forEach((log) => {
        const logId = log.id || log.uri || '';
        const matchIndex = endings.findIndex((ending) => logId.endsWith(ending));
        if (matchIndex !== -1) {
          matchingLogsMap.set(logId, { log, priority: matchIndex, isCumulative: logId.includes(':meter_power') });
        }
      });

      if (matchingLogsMap.size === 0) return null;

      let finalLogs = Array.from(matchingLogsMap.values());
      const hasBaseMeterPower = finalLogs.some((item) => (item.log.id || item.log.uri || '').endsWith(':meter_power'));

      if (hasBaseMeterPower) {
        finalLogs = finalLogs.filter((item) => {
          const id = item.log.id || item.log.uri || '';
          return id.endsWith(':meter_power') || id.endsWith(':meter_power.exported');
        });
      }

      try {
        const allEntries = [];
        for (let i = 0; i < finalLogs.length; i++) {
          const { log, isCumulative } = finalLogs[i];

          const logData = resolution === 'yesterday'
            ? await fetchYesterdayAndToday(api, log.id)
            : await fetchEntries(log.id);

          if (logData && logData.values && logData.values.length > 0) {
            let { values } = logData;
            if (isCumulative) {
              values = convertCumulativeToPower(values, this.getHomePowerCeilingW());
            }
            allEntries.push(...values.map((e) => ({
              t: new Date(e.t).getTime(),
              v: e.y !== undefined ? e.y : e.v,
            })));
          }
        }

        if (allEntries.length > 0) {
          const timeMap = new Map();
          allEntries.forEach((e) => {
            const currentVal = timeMap.get(e.t) || 0;
            timeMap.set(e.t, currentVal + e.v);
          });
          return Array.from(timeMap.entries()).map(([t, v]) => ({ t, v }));
        }
      } catch (err) {
        this.error(`Failed to fetch log entries for device ${deviceId}:`, err);
      }
      return null;
    };

    const sourceDevice = await this.getSourceDevice();
    if (!sourceDevice) {
      this.log('No grid source device found. Cannot reconstruct.');
      return [];
    }

    let gridEntries = [];
    const measurePowerEntries = await getLogEntriesForDevice(sourceDevice.id, [
      ':energy_power',
    ]);
    const measurePowerExportEntries = await getLogEntriesForDevice(sourceDevice.id, [
      ':measure_power.exported',
    ]);

    if (measurePowerEntries && measurePowerEntries.length > 0) {
      gridEntries = measurePowerEntries;
    }

    let importPowerEntries = [];
    let exportPowerEntries = [];
    if (gridEntries.length === 0) {
      const importEntries = await getLogEntriesForDevice(sourceDevice.id, [
        ':meter_power', ':meter_power.imported', ':meter_power.grid',
        ':meter_power.t1', ':meter_power.t2', ':meter_power.imported.t1', ':meter_power.imported.t2',
        ':meter_power.import', ':meter_power.total_power',
      ]);
      const exportEntries = await getLogEntriesForDevice(sourceDevice.id, [
        ':meter_power.exported', ':meter_power.t3', ':meter_power.t4',
        ':meter_power.exported.t1', ':meter_power.exported.t2',
        ':meter_power.rt1', ':meter_power.rt2', ':meter_power.export',
      ]);

      if (importEntries) {
        importPowerEntries = importEntries;
      }
      if (exportEntries) {
        exportPowerEntries = exportEntries;
      }
    }

    if (gridEntries.length === 0 && importPowerEntries.length === 0) {
      this.log('No grid power entries or cumulative meter logs found. Cannot reconstruct.');
      return [];
    }

    const solarEntriesList = [];
    const solarDriver = this.homey.drivers.getDriver('solar');
    if (solarDriver) {
      for (const dev of solarDriver.getDevices()) {
        const devId = dev.getSettings().homey_device_id;
        if (!devId) continue;
        let entries = await getLogEntriesForDevice(devId, [
          ':energy_power',
        ]);
        if (!entries || entries.length === 0) entries = await getLogEntriesForDevice(devId, [':meter_power']);
        if (entries && entries.length > 0) solarEntriesList.push({ devId, entries });
      }
    }

    const batteryEntriesList = [];
    const batDriver = this.homey.drivers.getDriver('battery');
    if (batDriver) {
      for (const dev of batDriver.getDevices()) {
        const devId = dev.getSettings().homey_device_id;
        if (!devId) continue;
        let entries = await getLogEntriesForDevice(devId, [
          ':measure_watt_avg', ':energy_power',
        ]);
        if (!entries || entries.length === 0) entries = await getLogEntriesForDevice(devId, [':meter_power']);
        if (entries && entries.length > 0) batteryEntriesList.push({ devId, entries });
      }
    }

    const evEntriesList = [];
    const evDriver = this.homey.drivers.getDriver('evCharger');
    if (evDriver) {
      for (const dev of evDriver.getDevices()) {
        const devId = dev.getSettings().homey_device_id;
        if (!devId) continue;
        let entries = await getLogEntriesForDevice(devId, [
          ':measure_watt_avg', ':energy_power',
        ]);
        if (!entries || entries.length === 0) entries = await getLogEntriesForDevice(devId, [':meter_power']);
        if (entries && entries.length > 0) evEntriesList.push({ devId, entries });
      }
    }

    const applianceEntriesList = [];
    if (withoutAppliances) {
      for (const dev of this.getApplianceDevices()) {
        const devId = dev.getSettings().homey_device_id;
        if (!devId) continue;
        let entries = await getLogEntriesForDevice(devId, [':energy_power']);
        if (!entries || entries.length === 0) entries = await getLogEntriesForDevice(devId, [':meter_power']);
        if (entries && entries.length > 0) applianceEntriesList.push({ devId, entries });
      }
    }

    let gridImportEntries = [];
    let gridExportEntries = [];
    if (gridEntries.length > 0) {
      gridImportEntries = gridEntries;
      const hasNegative = gridEntries.some((e) => (e.y !== undefined ? e.y : e.v) < -1);
      if (!hasNegative && measurePowerExportEntries && measurePowerExportEntries.length > 0) {
        gridExportEntries = measurePowerExportEntries;
      }
    } else {
      gridImportEntries = importPowerEntries;
      gridExportEntries = exportPowerEntries;
    }

    const reconstructed = combineComponentsToHomePower({
      gridImportEntries,
      gridExportEntries,
      solarEntriesList,
      batteryEntriesList,
      evEntriesList,
      applianceEntriesList,
      logger: (msg) => this.log(msg),
      maxPowerW: this.getHomePowerCeilingW(),
    });

    return reconstructed;
  }

  destroyListeners() {
    super.destroyListeners();
    this.phaseW = null;
    this.phaseHistory = null;
    if (this.retrainLoadListener) {
      this.retrainLoadListener.destroy();
      this.retrainLoadListener = null;
    }
  }

  stopPolling() {
    super.stopPolling();
    this.forecastEpoch = (this.forecastEpoch || 0) + 1;
    this.learningEpoch = (this.learningEpoch || 0) + 1;
    if (this.forecastTimeout) {
      this.homey.clearTimeout(this.forecastTimeout);
      this.forecastTimeout = null;
    }
    if (this.learningTimeout) {
      this.homey.clearTimeout(this.learningTimeout);
      this.learningTimeout = null;
    }
    if (this.initLearningTimeout) {
      this.homey.clearTimeout(this.initLearningTimeout);
      this.initLearningTimeout = null;
    }
    if (this.initialBackfillRetryTimeout) {
      this.homey.clearTimeout(this.initialBackfillRetryTimeout);
      this.initialBackfillRetryTimeout = null;
    }
    if (this.planUpdateTimeout) {
      this.homey.clearTimeout(this.planUpdateTimeout);
      this.planUpdateTimeout = null;
    }
  }
}

module.exports = GridDevice;
