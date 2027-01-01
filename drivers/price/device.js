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
const GenericDevice = require('../../lib/genericDeviceDrivers/generic_price_device');
const PriceFlows = require('../../lib/flows/PriceFlows');
const PriceFormula = require('../../lib/PriceFormula');
const PriceCalculator = require('../../lib/PriceCalculator');
const PriceSetup = require('../../lib/helpers/PriceSetup');
const DapTakeover = require('../../lib/helpers/DapTakeover');
const PriceDrivers = require('../../lib/helpers/PriceDrivers');
const FileStore = require('../../lib/helpers/FileStore');
const PriceDeviceProfile = require('../../lib/helpers/PriceDeviceProfile');
const PriceProfile = require('../../lib/strategies/PriceProfile');
const PriceContext = require('../../lib/helpers/PriceContext');
const PendingSetup = require('../../lib/helpers/PendingSetup');
const LoadSpread = require('../../lib/helpers/LoadSpread');

const FORMULA_KEYS = ['formula', 'export_formula'];
const MARKET_KEYS = ['commodity', 'tariffType', 'biddingZone', 'priceInterval'];
const PROFILE_KEYS = ['commodity', 'tariffType', 'biddingZone', 'currency', 'fetchExchangeRate'];
const PRICE_KEYS = [
  'tax', 'vat', 'fixedMarkupInclVat', 'taxInclVat', 'fixedMarkupTODInclVat', 'fixedMarkupWeekendInclVat', 'weekendOn', 'formula',
  'fixedMarkupTODSeason', 'fixedMarkupTODMonths', 'volumeTiers', 'volumePeriod', 'volumeTiersInclVat',
  'fixedMarkupWeekendTOD', 'fixedMarkupWeekendTODMonths', 'fixedMarkupWeekendTODSeason',
].flatMap((id) => [id, `export_${id}`]).concat(['export_bonus', 'export_bonusPercent', 'export_bonusFixed', 'export_bonusMarkup', 'export_bonusMax', 'export_bonusKwh', 'export_bonusWindows',
  'holidaysAsWeekend']);
const POWER_TRIGGERS = ['price_cheapest_next', 'price_cheapest_between', 'price_block_next', 'price_block_between', 'price_vs_avg'];
const GAS_TRIGGERS = ['price_vs_avg'];

class PriceDevice extends GenericDevice {

  async onInit() {
    if (PendingSetup.isDue(this) && await PendingSetup.applyIfDue(this)) return;
    if (this.getStoreValue('tariffFlowWarning')) await this.unsetStoreValue('tariffFlowWarning').catch((err) => this.error(err));
    await this.syncFormulaLabels().catch((err) => this.error(err));
    await DapTakeover.applyMonthAvg(this).catch((err) => this.error(err));
    await super.onInit();
    await this.updateGroupWarning().catch((err) => this.error(err));
    await PriceDeviceProfile.load(this).catch((err) => this.error(err));
    PendingSetup.watch(this);
    this.updateHolidays().catch((err) => this.error(err));
    this.homey.setTimeout(() => {
      if (!this.isDestroyed) PriceDeviceProfile.learn(this).catch((err) => this.error(err));
    }, 60000 + Math.random() * 60000);
  }

  async beforeBroadcast() {
    await PriceDeviceProfile.learnKnown(this);
    const avg = PriceProfile.average(this.priceProfile);
    if (this.hasCapability('measure_monetary.avg_4w')) {
      await this.setCapability('measure_monetary.avg_4w', typeof avg === 'number' ? Math.round(avg * 10000) / 10000 : null);
    }
  }

  async updateGroupWarning() {
    const commodity = this.commodity || PriceDrivers.commodityOf('price', this.getSettings());
    const warning = PriceDrivers.priceWarning(this.homey, commodity, this.getSettings().tariff_update_group, false);
    if (warning === this.groupWarningShown) return;
    this.groupWarningShown = warning;
    if (warning) await this.setWarning(warning);
    else await this.unsetWarning();
  }

  async onHourlyEvent() {
    await super.onHourlyEvent();
    await this.updateGroupWarning().catch((err) => this.error(err));
    await PriceDeviceProfile.learn(this).catch((err) => this.error(err));
    await this.updateHolidays().catch((err) => this.error(err));
  }

  createFlows() {
    return new PriceFlows(this);
  }

  usesMarketPrices() {
    return this.getSettings().tariffType !== 'fixed';
  }

  async fetchPrices() {
    if (this.usesMarketPrices()) return super.fetchPrices();
    try {
      const periods = this.getUTCPeriods();
      const step = this.priceInterval * 60 * 1000;
      const slots = [];
      for (let t = periods.yesterdayStart.getTime(); t < periods.tomorrowEnd.getTime(); t += step) {
        slots.push({ time: new Date(t), price: 0, provider: 'Fixed' });
      }
      slots.provider = 'Fixed';
      await this.processMarketPrices(slots, this.pricesProvider);
    } catch (error) {
      this.error(error);
    }
    return undefined;
  }

  capabilityOptions() {
    const options = super.capabilityOptions();
    const perDay = (24 * 60) / this.priceInterval;
    const units = (n) => ({ units: { en: `/${n}` } });
    if (this.hasCapability('meter_rank_price_h0_this_day')) options.meter_rank_price_h0_this_day = units(perDay);
    if (this.hasCapability('meter_rank_price_h0_next_8h')) options.meter_rank_price_h0_next_8h = units(perDay / 3);
    return options;
  }

  priceSettingKeys() {
    return [...super.priceSettingKeys(), ...PRICE_KEYS];
  }

  markupPrices(marketPrices) {
    const apply = (list, settings) => PriceFormula.applyPrices(list, settings, this.timeZone, this.priceContext || {});
    const pending = PendingSetup.get(this);
    const fromMs = PendingSetup.fromMs(this, pending);
    if (!pending || !Number.isFinite(fromMs) || MARKET_KEYS.some((id) => id in pending.settings)) return apply(marketPrices, this.settings);
    const at = (p) => new Date(p.time).getTime();
    const split = marketPrices.findIndex((p) => at(p) >= fromMs);
    if (split < 0) return apply(marketPrices, this.settings);
    const before = marketPrices.filter((p) => at(p) < fromMs);
    const after = marketPrices.filter((p) => at(p) >= fromMs);
    return [...apply(before, this.settings), ...apply(after, { ...this.settings, ...pending.settings })];
  }

  async onUninit() {
    PendingSetup.stop(this);
    return super.onUninit();
  }

  async applyPendingSetup(settings) {
    await this.applySetup(settings);
  }

  async onPendingSetupChanged() {
    if (!this.rawCombinedPrices || !this.rawCombinedPrices.length) return;
    await this.storePrices(this.rawCombinedPrices, this.rawMarketPrices, this.rawForecastPrices);
    await this.setCapabilitiesAndFlows({ noTriggers: true });
  }

  async planSetup(from, settings) {
    if (settings.commodity !== undefined && settings.commodity !== this.getSettings().commodity) {
      throw Error(this.homey.__('error_device_corrupt'));
    }
    this.validatePriceSettings({ ...PendingSetup.planned(this), ...settings });
    return PendingSetup.save(this, from, settings);
  }

  async refreshPriceContext() {
    const ctx = PriceContext.build(this);
    const key = PriceContext.keyOf(ctx, this.getSettings());
    this.priceContext = ctx;
    if (key === this.priceContextKey) return;
    this.priceContextKey = key;
    if (this.rawCombinedPrices && this.rawCombinedPrices.length) {
      const startMs = this.getUTCPeriods().periodStart.getTime();
      const fromNow = (list) => (Array.isArray(list) ? list.filter((p) => new Date(p.time).getTime() >= startMs) : list);
      await this.storePrices(fromNow(this.rawCombinedPrices), fromNow(this.rawMarketPrices), this.rawForecastPrices);
    }
  }

  async updateHolidays() {
    if (await PriceContext.updateHolidays(this)) this.priceContextKey = null;
  }

  monthAvgCaps() {
    return { thisMonth: 'measure_monetary.month_avg', lastMonth: 'measure_monetary.last_month_avg' };
  }

  priceTriggerIds() {
    return this.hasExport ? POWER_TRIGGERS : GAS_TRIGGERS;
  }

  priceTriggerTokens(price) {
    const exportPrice = this.hasExport && Number.isFinite(this.state.exportPriceNow) ? Number(this.state.exportPriceNow.toFixed(this.settings.decimals)) : 0;
    return { price, export: exportPrice };
  }

  async triggerNewPeriod() {
    const { app } = this.homey;
    if (!app || !app.trigger_price_new_period) return;
    await this.flushPriceCharts(app.price_new_period);
    const exportPrice = Number.isFinite(this.state.exportPriceNow) ? this.state.exportPriceNow : 0;
    await app.trigger_price_new_period(this, { import: this.state.priceNow, export: this.hasExport ? exportPrice : 0 });
  }

  async triggerNewPrices(tokens, state) {
    const { app } = this.homey;
    if (!app || !app.trigger_price_new_prices) return;
    await this.flushPriceCharts(app.price_new_prices, state.period);
    await app.trigger_price_new_prices(this, { ...tokens, export_prices: this.exportPricesJson(state.period) }, state);
  }

  exportPricesJson(period) {
    if (!this.hasExport) return '[]';
    let prices;
    if (period === 'next_hours') {
      prices = this.state && this.state.exportPricesNextHours;
    } else {
      const { start, end } = PriceCalculator.getPeriodRange(this.getUTCPeriods(), period);
      prices = PriceCalculator.selectExportPrices(this.prices, start, end);
    }
    return JSON.stringify((prices || []).map((p) => Math.round(p * 10000) / 10000));
  }

  async setPriceCapabilities() {
    const s = this.state;
    const next = s.pricesNextHours && s.pricesNextHours.length > 1 ? s.pricesNextHours[1] : null;
    await this.setCapability('measure_monetary.import', s.priceNow);
    await this.setCapability('measure_monetary.export', s.exportPriceNow);
    await this.setCapability('measure_monetary.export_solar', s.solarExportPricesNextHours ? s.solarExportPricesNextHours[0] ?? null : s.exportPriceNow);
    await this.setCapability('measure_monetary.next', next);
    await this.setCapability('measure_monetary.today_avg', s.priceThisDayAvg);
    await this.setCapability('measure_monetary.today_low', s.priceThisDayLowest);
    await this.setCapability('measure_monetary.today_high', s.priceThisDayHighest);
    await this.setCapability('measure_monetary.tomorrow_avg', s.priceNextDayAvg);
    await this.setCapability('measure_monetary.tomorrow_low', s.priceNextDayLowest);
    await this.setCapability('measure_monetary.tomorrow_high', s.priceNextDayHighest);
    await this.setCapability('measure_monetary.month_avg', s.priceThisMonthAvg);
    await this.setCapability('measure_monetary.last_month_avg', s.priceLastMonthAvg);
    await this.setCapability('hour_this_day_lowest', s.hourThisDayLowest);
    await this.setCapability('hour_this_day_highest', s.hourThisDayHighest);
    await this.setCapability('hour_next_day_lowest', s.hourNextDayLowest);
    await this.setCapability('hour_next_day_highest', s.hourNextDayHighest);
    const rank = (prices) => [...prices].sort((a, b) => a - b).findIndex((val) => val === s.priceNow) + 1;
    await this.setCapability('meter_rank_price_h0_this_day', rank(s.pricesThisDay));
    await this.setCapability('meter_rank_price_h0_next_8h', rank(s.pricesNext8h));
  }

  async syncFormulaLabels() {
    const settings = this.getSettings();
    const labels = {
      formulaInUse: PriceFormula.formulaOf(settings, 'import'),
      export_formulaInUse: PriceFormula.formulaOf(settings, 'export'),
    };
    if (Object.keys(labels).some((id) => labels[id] !== settings[id])) await this.setSettings(labels);
  }

  validatePriceSettings(settings) {
    FORMULA_KEYS.forEach((id) => {
      const formula = String(settings[id] || '').trim();
      if (!formula) return;
      try {
        PriceFormula.validate(formula, id === 'export_formula' ? 'export' : 'import');
      } catch (err) {
        throw PriceSetup.translateError(this.homey, err);
      }
    });
    PriceSetup.checkTOD(this.homey, settings);
  }

  async onSettings({ oldSettings, newSettings, changedKeys }) {
    if (EnergyExclude.onlyHomeyEnergy(changedKeys)) return undefined;
    LoadSpread.urgent(this);
    if (['commodity', 'tariffType', 'biddingZone'].some((id) => changedKeys.includes(id))) {
      throw Error(this.homey.__('price_setup.error_use_repair'));
    }
    this.validatePriceSettings(newSettings);
    if (changedKeys.includes('priceInterval')) await this.resetPrices();
    if (PROFILE_KEYS.some((id) => changedKeys.includes(id))) await PriceDeviceProfile.reset(this);
    return super.onSettings({ oldSettings, newSettings, changedKeys });
  }

  async resetPrices() {
    this.prices = [{ time: null, price: null, muPrice: null }];
    this.marketPrices = [];
    this.rawCombinedPrices = [];
    this.rawMarketPrices = [];
    this.rawForecastPrices = [];
    this.rawOutlook = [];
    this.priceOutlook = new Map();
    this.priceHistory = [];
    const files = await FileStore.open(this);
    GenericDevice.STORED_PRICES.forEach((key) => files.set(key, []));
  }

  async applySetup(settings) {
    const old = this.getSettings();
    this.validatePriceSettings({ ...old, ...settings });
    const marketChanged = MARKET_KEYS.some((id) => settings[id] !== undefined && settings[id] !== old[id]);
    const capsChanged = this.driver.capabilitiesFor(old) !== this.driver.capabilitiesFor({ ...old, ...settings });
    await this.setSettings(settings);
    this.settings = this.getSettings();
    if (capsChanged) this.migrated = false;
    if (marketChanged) {
      await this.resetPrices();
      this.migrated = false;
    }
    if (PROFILE_KEYS.some((id) => settings[id] !== undefined && settings[id] !== old[id])) {
      await PriceDeviceProfile.reset(this);
    }
    this.restartDevice(1000)
      .then(() => this.emitGroupLeft(old, this.getSettings()))
      .catch((err) => this.error(err));
  }

  async updatePriceSettings(values) {
    const old = this.getSettings();
    const settings = { ...old, ...values };
    if (settings.tariffType === 'fixed') settings.priceInterval = PriceSetup.fixedInterval(settings);
    this.validatePriceSettings(settings);
    if (settings.priceInterval !== old.priceInterval) {
      await this.applySetup({ ...values, priceInterval: settings.priceInterval });
      return;
    }
    await this.setSettings({
      ...values,
      formulaInUse: PriceFormula.formulaOf(settings, 'import'),
      export_formulaInUse: PriceFormula.formulaOf(settings, 'export'),
    });
    this.settings = this.getSettings();
    if (this.rawCombinedPrices && this.rawCombinedPrices.length) {
      await this.storePrices(this.rawCombinedPrices, this.rawMarketPrices, this.rawForecastPrices);
      await this.setCapabilitiesAndFlows({ noTriggers: true });
    }
  }

}

module.exports = PriceDevice;
