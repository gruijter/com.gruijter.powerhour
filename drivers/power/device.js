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
const PowerFlows = require('../../lib/flows/PowerFlows');
const ApplianceModel = require('../../lib/strategies/ApplianceModel');
const ApplianceWindows = require('../../lib/strategies/ApplianceWindows');
const { getApplianceWeeklyChart, getApplianceProgramChart } = require('../../lib/charts/ApplianceChart');
const { getChargeChart } = require('../../lib/charts/ChargeChart');
const ChartImages = require('../../lib/helpers/ChartImages');
const ChargeDeviceHelpers = require('../../lib/helpers/ChargeDeviceHelpers');
const EvHistory = require('../../lib/helpers/EvHistory');
const InsightsHistory = require('../../lib/helpers/InsightsHistory');
const TrainRetry = require('../../lib/helpers/TrainRetry');
const TimeHelpers = require('../../lib/helpers/TimeHelpers');
const EvPlanner = require('../../lib/strategies/EvPlanner');
const LoadSpread = require('../../lib/helpers/LoadSpread');
const MoneyUnit = require('../../lib/helpers/MoneyUnit');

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
    meter_source: 'meter_power',
    measure_source: 'measure_watt_avg',
    minMaxPrefix: 'measure_watt',
  },
};

const APPLIANCE_SAMPLE_MS = 60 * 1000;
const APPLIANCE_SAVE_MS = 15 * 60 * 1000;
const RECENT_MS = 3 * 60 * 60 * 1000;
const SLOT_HISTORY = 200;
const { SLOT_MS } = ApplianceModel;
const PLANNED_START_MS = 30 * 60 * 1000;
const PLAN_LEAD_MS = 2 * 60 * 60 * 1000;
const WINDOW_HORIZON_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_PLAN_H = 12;
const MAX_PLAN_H = 24;
const DEFAULT_RUN_MIN = 120;

class PowerDevice extends GenericDevice {

  async onInit() {
    this.ds = deviceSpecifics;
    this.flows = new PowerFlows(this);
    await this.movePlanMode().catch(this.error);
    const mode = this.driver.constructor.applianceMode(this.getSettings());
    this.isAppliance = mode !== 'off';
    this.appliancePlanning = mode === 'plan';
    if (this.isAppliance) await ChartImages.registerChartImages(this, this.driver.ds.chartImages);
    await super.onInit().catch(this.error);
    await this.initAppliance().catch(this.error);
  }

  async movePlanMode() {
    if (this.driver.id !== 'power' || this.getSettings().appliance_mode !== 'plan') return;
    await this.setSettings({ appliance_mode: 'forecast' });
    this.log('Appliance mode plan moved to forecast: plan mode is now the Smart Appliance driver');
    await this.homey.notifications.createNotification({ excerpt: this.homey.__('appliance_plan_moved', { device: this.getName() }) });
  }

  async initAppliance() {
    this.stopAppliance();
    if (!this.isAppliance || this.isDestroyed) {
      this.applianceModel = null;
      this.appliancePlan = null;
      await this.checkApplianceReady();
      if (!this.isDestroyed && this.getSettings().appliance_status !== '-') await this.setSettings({ appliance_status: '-' }).catch(this.error);
      return;
    }
    this.applianceModel = (await this.getStoreValue('applianceModel')) || ApplianceModel.initModel();
    this.appliancePlan = (await this.getStoreValue('appliancePlan')) || null;
    await this.migrateApplianceWindows();
    this.applianceReadyTimes = ApplianceWindows.parseTimes(this.getSettings().appliance_ready_by) || [];
    this.applianceWindowDone = (await this.getStoreValue('applianceWindowDone')) || {};
    for (const key of ['applianceReadyBy', 'applianceAdvice', 'applianceDays']) {
      if (this.getStoreKeys().includes(key)) await this.unsetStoreValue(key).catch(this.error);
    }
    this.applianceSlots = (await this.getStoreValue('applianceSlots')) || [];
    if (this.migrateApplianceDeadlines()) {
      await this.saveAppliance();
      await this.setStoreValue('appliancePlan', this.appliancePlan).catch(this.error);
    }
    const source = this.getSettings().homey_device_id;
    const target = this.getSettings().appliance_device_id || null;
    if (!this.applianceModel.source) this.applianceModel.source = source;
    if (this.applianceModel.target === undefined) this.applianceModel.target = target;
    if (this.applianceModel.source !== source || this.applianceModel.target !== target) {
      this.log(`Appliance source changed (${this.applianceModel.source}/${this.applianceModel.target} → ${source}/${target}): learning again`);
      this.applianceModel = { ...ApplianceModel.initModel(), source, target };
      this.appliancePlan = null;
      await this.setStoreValue('appliancePlan', null).catch(this.error);
      await this.onApplianceSourceChanged();
    }
    if (this.applianceModel.bootstrapped !== ApplianceModel.BOOTSTRAP_VERSION) await this.bootstrapAppliance().catch(this.error);
    this.recentMeter = [];
    this.applianceSaveTm = Date.now();
    if (!this.applianceListeners) this.applianceListeners = new Set();
    const listen = (cap, fn) => {
      if (this.applianceListeners.has(cap)) return;
      this.applianceListeners.add(cap);
      this.registerCapabilityListener(cap, (value) => {
        LoadSpread.urgent(this);
        return fn(value);
      });
    };
    for (const day of this.appliancePlanning ? [] : ['today', 'tomorrow']) {
      if (this.hasCapability(`appliance_${day}`)) listen(`appliance_${day}`, (value) => this.setApplianceDay(day, value));
    }
    listen('button.retrain', async () => {
      this.log('Appliance retrain via button.retrain');
      await this.bootstrapAppliance();
      await this.showAppliance();
    });
    this.applianceTimer = this.homey.setInterval(() => {
      this.sampleAppliance().catch(this.error);
    }, APPLIANCE_SAMPLE_MS);
    await this.refreshGroupPrices().catch(this.error);
    await this.updateApplianceDisplay();
    await this.updateAppliancePlanDisplay();
  }

  async showAppliance() {
    await this.checkApplianceReady();
    await this.updateApplianceDisplay();
    await this.updateAppliancePlanDisplay();
    this.notifyGrid();
  }

  planApplianceRetry(attempt) {
    TrainRetry.schedule(this, 'appliance', attempt, async (n) => {
      if (!this.applianceModel) return;
      if (this.applianceModel.run) {
        this.planApplianceRetry(attempt);
        return;
      }
      await this.bootstrapAppliance(n);
      await this.showAppliance();
    });
  }

  async bootstrapAppliance(attempt = 0) {
    TrainRetry.cancel(this, 'appliance');
    let api;
    try {
      api = this.homey.app.api;
    } catch {
    }
    if (!api) {
      this.planApplianceRetry(attempt);
      return;
    }
    api = InsightsHistory.tracked(api);
    const endDate = new Date();
    const entries = await EvHistory.fetchPowerLog({
      api,
      deviceId: this.getSettings().homey_device_id,
      capNames: ['energy_power', 'meter_power'],
      startDate: new Date(endDate.getTime() - 14 * 24 * 60 * 60 * 1000),
      endDate,
      coarseResolutions: ['last14Days', 'last7Days'],
    }) || [];
    if (!this.applianceModel || this.isDestroyed) return;
    if (api.failed) {
      this.planApplianceRetry(attempt);
      if (!entries.length) return;
    }
    if (attempt > 0 && this.applianceModel.run) {
      this.planApplianceRetry(attempt - 1);
      return;
    }
    const model = ApplianceModel.learnHistory(ApplianceModel.initModel(), entries, {
      timezone: this.timeZone,
      meterNowKwh: this.getCapabilityValue(this.ds.cmap.meter_source) || 0,
      planned: ((this.applianceModel && this.applianceModel.runs) || []).filter((r) => r.deadline),
    });
    model.bootstrapped = ApplianceModel.BOOTSTRAP_VERSION;
    model.source = this.getSettings().homey_device_id;
    model.runs = ApplianceModel.mergeRuns(model.runs, this.applianceModel && this.applianceModel.runs);
    this.applianceModel = model;
    await this.saveAppliance();
    this.log(`Appliance learned from history: ${entries.length} entries, ${model.runs.length} runs`);
  }

  migrateApplianceDeadlines() {
    const items = [...this.applianceModel.runs, this.applianceModel.run, this.appliancePlan].filter((x) => x && x.readyBy);
    items.forEach((x) => {
      x.deadline = x.readyBy;
      delete x.readyBy;
    });
    return items.length > 0;
  }

  stopAppliance() {
    TrainRetry.cancel(this, 'appliance');
    if (this.applianceTimer) {
      this.homey.clearInterval(this.applianceTimer);
      this.applianceTimer = null;
    }
  }

  async saveAppliance() {
    if (!this.applianceModel) return;
    this.applianceSaveTm = Date.now();
    await this.setStoreValue('applianceModel', this.applianceModel).catch(this.error);
    await this.setStoreValue('applianceSlots', this.applianceSlots || []).catch(this.error);
  }

  recordApplianceSlot(t, meterKwh) {
    const last = this.lastSlotMeter;
    this.lastSlotMeter = { t, meter: meterKwh };
    if (!last || meterKwh < last.meter || t - last.t > 10 * APPLIANCE_SAMPLE_MS) return false;
    const slot = Math.floor(last.t / SLOT_MS) * SLOT_MS;
    const entry = this.applianceSlots[this.applianceSlots.length - 1];
    if (entry && entry.t === slot) entry.kwh += meterKwh - last.meter;
    else this.applianceSlots.push({ t: slot, kwh: meterKwh - last.meter });
    if (this.applianceSlots.length > SLOT_HISTORY) this.applianceSlots.shift();
    return !entry || entry.t !== slot;
  }

  onApplianceSourceChanged() {
    return Promise.resolve();
  }

  applianceDeadlineFor() {
    const plan = this.appliancePlan;
    const fired = this.windowStart;
    return (start) => {
      if (plan && plan.startMs && Math.abs(start - plan.startMs) <= PLANNED_START_MS) return plan.deadline;
      return fired && Math.abs(start - fired.startMs) <= PLANNED_START_MS ? fired.deadline : null;
    };
  }

  smartRunningNow() {
    return false;
  }

  smartEndedNow() {
    return false;
  }

  smartBlocksStart() {
    return false;
  }

  async sampleAppliance() {
    if (!this.applianceModel || this.isDestroyed || !this.initReady) return;
    const t = Date.now();
    const powerW = this.getCapabilityValue('measure_watt_avg');
    const meterKwh = this.getCapabilityValue(this.ds.cmap.meter_source);
    if (typeof powerW !== 'number' || typeof meterKwh !== 'number') return;
    this.recentMeter.push({ t, meter: meterKwh });
    while (this.recentMeter.length && this.recentMeter[0].t < t - RECENT_MS) this.recentMeter.shift();
    const newSlot = this.recordApplianceSlot(t, meterKwh);

    const profile = this.getApplianceProfile();
    const skipToday = this.applianceOffDates().includes(ApplianceModel.localDay(t, this.timeZone).date);
    const {
      model, event, run, restarted,
    } = ApplianceModel.processSample(this.applianceModel, {
      t,
      powerW,
      meterKwh,
      timezone: this.timeZone,
      deadlineFor: this.applianceDeadlineFor(),
      fullMin: profile ? profile.fullMin : null,
      endHoldMin: profile ? profile.endHoldMin : null,
      shortestMin: profile ? profile.shortestMin : null,
      skipToday,
      smartRunning: this.smartRunningNow(),
      blockStart: this.smartBlocksStart(t),
      smartEnded: this.smartEndedNow(),
    });
    const before = this.applianceModel.run;
    this.applianceModel = model;
    if (event === 'started') await this.onApplianceStarted(t);
    if (event === 'finished' && before && !before.confirmed && run && run.start === before.start) await this.onApplianceConfirmed(run.start);
    if (event === 'finished') await this.onApplianceFinished(run);
    if (restarted) await this.onApplianceStarted(t);
    const live = this.applianceModel.run;
    if (live && !live.confirmed && ApplianceModel.isConfirmedRun(live)) {
      live.confirmed = true;
      await this.onApplianceConfirmed(live.start);
    }
    await this.checkPlannedStart(t);
    await this.checkWindows(t);
    await this.checkStartTriggers(t);
    if (event || t - this.applianceSaveTm >= APPLIANCE_SAVE_MS) await this.saveAppliance();
    if (event) this.notifyGrid();
    if (event === 'finished' || this.applianceModel.day !== this.applianceReadyDay) {
      this.applianceReadyDay = this.applianceModel.day;
      await this.checkApplianceReady();
    }
    if (event || newSlot) await this.updateAppliancePlanDisplay();
  }

  isApplianceReady() {
    return ApplianceModel.isReady(this.applianceModel, this.getApplianceProfile());
  }

  async checkApplianceReady() {
    const ready = this.isApplianceReady();
    if (!!(await this.getStoreValue('applianceReady')) === ready) return;
    await this.setStoreValue('applianceReady', ready).catch(this.error);
    this.log(`Appliance ${ready ? 'ready: added to' : 'removed from'} the grid forecast`);
    this.retrainGrid();
  }

  retrainGrid() {
    try {
      this.homey.drivers.getDriver('grid').getDevices().forEach((dev) => {
        if (typeof dev.retrainLoadModel === 'function') dev.retrainLoadModel(true).catch(this.error);
      });
    } catch {
    }
  }

  getApplianceProfile() {
    const runs = this.applianceModel ? this.applianceModel.runs : [];
    const last = runs[runs.length - 1];
    const key = `${runs.length}|${last ? last.start : ''}`;
    if (!this.applianceProfileCache || this.applianceProfileCache.key !== key) {
      this.applianceProfileCache = { key, profile: ApplianceModel.getProfile(this.applianceModel) };
    }
    return this.applianceProfileCache.profile;
  }

  hhmm(ms) {
    const local = TimeHelpers.toLocalDate(new Date(ms), this.timeZone);
    return `${String(local.getHours()).padStart(2, '0')}:${String(local.getMinutes()).padStart(2, '0')}`;
  }

  dayHhmm(ms) {
    const lang = this.homey.i18n.getLanguage() || 'en';
    return `${new Date(ms).toLocaleDateString(lang, { weekday: 'short', timeZone: this.timeZone })} ${this.hhmm(ms)}`;
  }

  async onApplianceStarted(t) {
    LoadSpread.urgent(this);
    const profile = this.getApplianceProfile();
    const runStart = this.applianceModel.run ? this.applianceModel.run.start : t;
    const planned = this.applianceModel.run && this.applianceModel.run.deadline;
    this.log(`Appliance program started at ${this.hhmm(runStart)}${planned ? `, planned, start by ${this.hhmm(planned)}` : ''}`);
    const tokens = profile
      ? { expected_end: this.hhmm(runStart + profile.durationMin * 60000), expected_kwh: profile.kwh, duration: profile.durationMin }
      : { expected_end: '', expected_kwh: 0, duration: 0 };
    if (this.homey.app.trigger_appliance_started) await this.homey.app.trigger_appliance_started(this, tokens, {});
  }

  async onApplianceConfirmed(runStart) {
    const plan = this.appliancePlan;
    const inPlan = !!plan && runStart >= this.planScopeFrom(plan) && runStart <= plan.deadline + PLANNED_START_MS;
    this.log(`Appliance program confirmed (start ${this.hhmm(runStart)})${inPlan ? ', ends the flow plan' : ''}`);
    if (inPlan) await this.setAppliancePlan(null);
    else await this.updateAppliancePlanDisplay();
  }

  planScopeFrom(plan) {
    const from = plan.earliest || plan.fixedStartMs || plan.createdMs || plan.startMs;
    const scope = from === plan.createdMs ? from : from - PLAN_LEAD_MS;
    return plan.createdMs ? Math.max(plan.createdMs, scope) : scope;
  }

  async onApplianceFinished(run) {
    const kwh = Math.round(run.kwh.reduce((a, v) => a + v, 0) * 1000) / 1000;
    const duration = Math.round((run.end - run.start) / 60000);
    this.log(`Appliance program finished: ${kwh} kWh, ${duration} min`);
    await this.updateApplianceDisplay();
    if (this.homey.app.trigger_appliance_finished) await this.homey.app.trigger_appliance_finished(this, { kwh, duration }, {});
  }

  async updateApplianceDisplay() {
    const profile = this.getApplianceProfile();
    const { runs } = this.applianceModel;
    const text = profile
      ? this.homey.__('appliance_status', {
        runs: profile.runs,
        kwh: profile.kwh,
        duration: profile.durationMin,
        peak: profile.peakW,
        starts: ApplianceModel.startsPerWeek(this.applianceModel).toFixed(1),
      })
      : this.homey.__('appliance_status_learning', { runs: runs.length, min: ApplianceModel.MIN_RUNS });
    if (this.getSettings().appliance_status !== text) await this.setSettings({ appliance_status: text }).catch(this.error);
    const lang = this.homey.i18n.getLanguage() || 'en';
    const dayNames = [0, 1, 2, 3, 4, 5, 6].map((i) => new Date(Date.UTC(2026, 8, 28 + i, 12))
      .toLocaleDateString(lang, { weekday: 'short', timeZone: 'UTC' }));
    const chart = getApplianceWeeklyChart(ApplianceModel.getWeekly(this.applianceModel, this.timeZone), {
      dayNames,
      labels: {
        learned: this.homey.__('appliance_chart_learned'),
        assumed: this.homey.__('ev_chart_assumed'),
        axis: this.homey.__('appliance_chart_runs'),
      },
    });
    if (chart && this.applianceWeeklyImage) {
      this.chartApplianceWeekly = chart;
      await this.applianceWeeklyImage.update().catch(this.error);
    }
    const program = getApplianceProgramChart(profile, runs.filter((r) => !r.coarse).pop() || null, {
      typical: this.homey.__('appliance_chart_typical'),
      estimate: this.homey.__('appliance_chart_estimate'),
      last: this.homey.__('appliance_chart_last'),
    });
    if (program && this.applianceProgramImage) {
      this.chartApplianceProgram = program;
      await this.applianceProgramImage.update().catch(this.error);
    }
  }

  notifyGrid() {
    let grid;
    try {
      grid = this.homey.drivers.getDriver('grid').getDevices();
    } catch {
      return;
    }
    grid.forEach((dev) => {
      if (typeof dev.onChargePlanUpdated === 'function') dev.onChargePlanUpdated(this);
    });
  }

  getForecastSeries(startMs, endMs) {
    if (!this.isApplianceReady()) return null;
    return ApplianceModel.getForecastSeries(
      this.applianceModel,
      this.getApplianceProfile(),
      startMs,
      endMs,
      Date.now(),
      this.timeZone,
      this.appliancePlan && this.appliancePlan.startMs ? this.appliancePlan : null,
      (ms) => this.priceAt(ms),
      this.forecastDays(),
    );
  }

  getAvgPower(startMs, endMs) {
    const samples = this.recentMeter || [];
    if (!this.applianceModel || samples.length < 2 || !(endMs > startMs)) return null;
    const meterAt = (ms) => {
      if (ms < samples[0].t - APPLIANCE_SAMPLE_MS || ms > samples[samples.length - 1].t + 2 * APPLIANCE_SAMPLE_MS) return null;
      let i = samples.findIndex((s) => s.t >= ms);
      if (i === -1) return samples[samples.length - 1].meter;
      if (i === 0) return samples[0].meter;
      const a = samples[i - 1];
      const b = samples[i];
      i = (ms - a.t) / (b.t - a.t);
      return a.meter + (b.meter - a.meter) * i;
    };
    const from = meterAt(startMs);
    const to = meterAt(endMs);
    if (from === null || to === null) return null;
    return Math.max(0, ((to - from) * 3600000000) / (endMs - startMs));
  }

  priceEntryAt(ms) {
    const intervalMs = (this.priceInterval || 60) * 60 * 1000;
    const minute = Math.floor(Date.now() / 60000);
    let memo = this.priceEntryMemo;
    if (!memo || memo.minute !== minute || memo.prices !== this.groupPrices
      || memo.history !== this.groupPriceHistory || memo.intervalMs !== intervalMs) {
      memo = {
        minute, prices: this.groupPrices, history: this.groupPriceHistory, intervalMs, entries: new Map(),
      };
      this.priceEntryMemo = memo;
    }
    if (memo.entries.has(ms)) return memo.entries.get(ms);
    const entry = this._findPriceEntryForSlot(this.groupPrices, ms, intervalMs)
      || this._findPriceEntryForSlot(this.groupPriceHistory, ms, intervalMs);
    memo.entries.set(ms, entry);
    return entry;
  }

  priceAt(ms) {
    const entry = this.priceEntryAt(ms);
    if (!entry) return null;
    if (typeof entry.muPrice === 'number') return entry.muPrice;
    return typeof entry.price === 'number' ? entry.price : null;
  }

  nextLocalTime(hhmm) {
    return TimeHelpers.nextLocalTime(hhmm, this.timeZone);
  }

  async planStartBy(deadline, earliest = null, extra = {}) {
    if (!this.getApplianceProfile()) throw Error(this.homey.__('error_appliance_not_learned', { runs: ApplianceModel.MIN_RUNS }));
    return this.setAppliancePlan({
      ...extra, earliest, deadline, notified: false, createdMs: Date.now(),
    });
  }

  async setAppliancePlan(plan) {
    this.appliancePlan = plan;
    this.replanAppliance();
    if (plan) this.log(`Appliance planned: start ${this.dayHhmm(plan.startMs)}, start by ${this.dayHhmm(plan.deadline)}`);
    await this.setStoreValue('appliancePlan', this.appliancePlan).catch(this.error);
    await this.updateAppliancePlanDisplay();
    this.notifyGrid();
    return this.appliancePlan;
  }

  replanAppliance() {
    const plan = this.appliancePlan;
    const profile = this.getApplianceProfile();
    if (!plan || plan.notified) return;
    const now = Date.now();
    const priceAt = (ms) => this.priceAt(ms);
    if (plan.fixedStartMs) {
      plan.startMs = plan.fixedStartMs;
      plan.cost = profile ? ApplianceModel.runCost(profile, priceAt, plan.startMs) : null;
      plan.costNow = profile ? ApplianceModel.runCost(profile, priceAt, now) : null;
      return;
    }
    if (!profile) return;
    const nowMs = Math.max(now, plan.earliest || 0);
    const best = ApplianceModel.bestStart(profile, { priceAt, nowMs, latestStartMs: plan.deadline });
    plan.startMs = best ? best.startMs : Math.max(nowMs, plan.deadline);
    plan.cost = best ? best.cost : null;
    plan.costNow = best ? best.costNow : null;
    if (nowMs > now) plan.costNow = ApplianceModel.runCost(profile, priceAt, now);
  }

  async checkPlannedStart(t) {
    const plan = this.appliancePlan;
    if (!plan) return;
    if (t > plan.deadline + PLANNED_START_MS) {
      await this.setAppliancePlan(null);
      return;
    }
    if (plan.notified || t < plan.startMs || this.applianceModel.run) return;
    const last = this.applianceModel.runs[this.applianceModel.runs.length - 1];
    const profile = this.getApplianceProfile();
    const recentMs = profile ? profile.durationMin * 60000 : PLAN_LEAD_MS;
    if (last && last.start >= (plan.createdMs || 0) && t - last.end < recentMs) {
      this.log(`Appliance planned start skipped: a program ran ${this.hhmm(last.start)}-${this.hhmm(last.end)}`);
      await this.setAppliancePlan(null);
      return;
    }
    plan.notified = true;
    await this.setStoreValue('appliancePlan', plan).catch(this.error);
    this.log('Appliance planned start reached');
    const { expected_end: expectedEnd, cost } = this.planTokens(plan);
    await this.triggerTimeToStart({ expected_end: expectedEnd, cost }, t);
    await this.updateAppliancePlanDisplay();
  }

  async updateTariffHistory(...args) {
    await super.updateTariffHistory(...args);
    if (!this.applianceModel) return;
    await this.refreshGroupPrices().catch(this.error);
    if (this.appliancePlan && !this.appliancePlan.notified) {
      const before = this.appliancePlan.startMs;
      this.replanAppliance();
      if (this.appliancePlan.startMs !== before) {
        await this.setStoreValue('appliancePlan', this.appliancePlan).catch(this.error);
        this.notifyGrid();
      }
    }
    await this.updateAppliancePlanDisplay();
  }

  async checkStartTriggers(t) {
    const slot = Math.floor(t / SLOT_MS) * SLOT_MS;
    if (slot === this.startTriggerSlot || t - slot > 3 * APPLIANCE_SAMPLE_MS) return;
    this.startTriggerSlot = slot;
    const profile = this.getApplianceProfile();
    if (!profile || this.applianceModel.run) return;
    const cost = ApplianceModel.runCost(profile, (ms) => this.priceAt(ms), slot);
    const tokens = {
      expected_end: this.hhmm(t + ApplianceModel.runMs(profile)),
      cost: cost === null ? 0 : Math.round(cost * 10000) / 10000,
    };
    const { app } = this.homey;
    if (app.trigger_appliance_cheapest_start_between) await app.trigger_appliance_cheapest_start_between(this, tokens, {});
    if (app.trigger_appliance_cheapest_start_next_hours) await app.trigger_appliance_cheapest_start_next_hours(this, tokens, {});
  }

  isCheapestStart(fromMs, toMs) {
    const profile = this.getApplianceProfile();
    if (!profile) throw Error(this.homey.__('error_appliance_not_learned', { runs: ApplianceModel.MIN_RUNS }));
    const slot = Math.floor(Date.now() / SLOT_MS) * SLOT_MS;
    if (!(slot >= fromMs && slot < toMs)) return false;
    const best = ApplianceModel.cheapestSlotStart(profile, { priceAt: (ms) => this.priceAt(ms), fromMs, toMs });
    return !!best && best.startMs === slot;
  }

  isCheapestStartBetween(from, to) {
    const fromH = TimeHelpers.parseClock(from);
    const toH = TimeHelpers.parseClock(to);
    if (fromH === null || fromH >= 24) throw Error(this.homey.__('error_invalid_time', { time: from }));
    if (toH === null) throw Error(this.homey.__('error_invalid_time', { time: to }));
    const slot = Math.floor(Date.now() / SLOT_MS) * SLOT_MS;
    const window = ApplianceModel.startWindow(fromH, toH, slot - 1, this.timeZone);
    if (!window) return false;
    return this.isCheapestStart(window.windowFromMs, window.toMs + 1);
  }

  isCheapestStartNextHours(period) {
    const slot = Math.floor(Date.now() / SLOT_MS) * SLOT_MS;
    return this.isCheapestStart(slot, slot + Number(period) * 3600000);
  }

  windowsActive() {
    return !!(this.applianceReadyTimes && this.applianceReadyTimes.length);
  }

  async migrateApplianceWindows() {
    const settings = this.getSettings();
    const parsed = ApplianceWindows.parse(settings.appliance_windows);
    if (!parsed || !parsed.length || settings.appliance_ready_by !== undefined) return;
    const length = (w) => ((w.toH - w.fromH + 24) % 24) || 24;
    const windows = parsed.filter((w) => length(w) < 24);
    const profile = this.getApplianceProfile();
    const runH = (profile ? profile.durationMin : DEFAULT_RUN_MIN) / 60;
    const quarter = (h) => (Math.ceil(h * 4) / 4) % 24;
    const times = ApplianceWindows.parseTimes(windows.map((w) => TimeHelpers.formatClock(quarter(w.toH + runH))).join(', ')) || [];
    const planH = windows.length ? Math.min(MAX_PLAN_H, Math.max(1, Math.ceil(Math.max(...windows.map(length)) + runH))) : DEFAULT_PLAN_H;
    await this.setSettings({ appliance_ready_by: ApplianceWindows.formatTimes(times), appliance_plan_hours: planH, appliance_windows: '' })
      .catch(this.error);
  }

  ranIn(w) {
    const inside = (r) => r && r.start >= w.fromMs && r.start < w.toMs;
    return inside(this.applianceModel.run) || this.applianceModel.runs.some(inside);
  }

  windowPlans(now = Date.now(), endMs = now + WINDOW_HORIZON_MS) {
    if (!this.applianceModel || !this.windowsActive()) return [];
    const profile = this.getApplianceProfile();
    const priceAt = (ms) => this.priceAt(ms);
    const slot = Math.floor(now / SLOT_MS) * SLOT_MS;
    const done = this.applianceWindowDone || {};
    const planH = Number(this.getSettings().appliance_plan_hours) || DEFAULT_PLAN_H;
    const runMs = (profile ? profile.durationMin : DEFAULT_RUN_MIN) * 60000;
    return ApplianceWindows.readyOccurrences(this.applianceReadyTimes, planH, runMs, now, endMs, this.timeZone)
      .filter((w) => w.toMs > now && !done[w.key] && !this.ranIn(w))
      .map((w) => {
        const fromMs = Math.max(w.fromMs, slot);
        const best = profile ? ApplianceModel.cheapestSlotStart(profile, { priceAt, fromMs, toMs: w.toMs }) : null;
        return { ...w, startMs: best ? best.startMs : fromMs, cost: best ? best.cost : null };
      });
  }

  async triggerTimeToStart(tokens, t) {
    const minute = Math.floor(t / 60000);
    if (this.timeToStartMinute === minute) return;
    this.timeToStartMinute = minute;
    if (this.homey.app.trigger_appliance_planned_start) await this.homey.app.trigger_appliance_planned_start(this, tokens, {});
  }

  async checkWindows(t) {
    if (this.applianceModel.run) return;
    const due = this.windowPlans(t, t + 1).filter((w) => w.fromMs <= t && w.startMs <= t);
    if (!due.length) return;
    const yesterday = ApplianceModel.localDay(t - 24 * 3600000, this.timeZone).date;
    const done = Object.fromEntries(Object.entries(this.applianceWindowDone || {}).filter(([key]) => key.split('#')[0] >= yesterday));
    due.forEach((w) => {
      done[w.key] = t;
    });
    this.applianceWindowDone = done;
    await this.setStoreValue('applianceWindowDone', done).catch(this.error);
    const w = due[due.length - 1];
    this.windowStart = { startMs: Math.floor(t / SLOT_MS) * SLOT_MS, deadline: w.toMs };
    this.log(`Appliance start window ${this.hhmm(w.fromMs)}-${this.hhmm(w.toMs)}: time to start`);
    const { expected_end: expectedEnd, cost } = this.planTokens({ startMs: t, cost: w.cost, costNow: null });
    await this.triggerTimeToStart({ expected_end: expectedEnd, cost }, t);
    await this.updateAppliancePlanDisplay();
  }

  async cancelAppliancePlan() {
    await this.setAppliancePlan(null);
  }

  forecastDays() {
    const now = Date.now();
    if (!this.appliancePlanning) {
      const dates = this.applianceOffDates();
      return dates.length ? { dates, starts: [] } : null;
    }
    const dates = new Set();
    for (let t = now; t <= now + WINDOW_HORIZON_MS + 24 * 3600000; t += 6 * 3600000) dates.add(ApplianceModel.localDay(t, this.timeZone).date);
    return { dates: [...dates], starts: this.windowPlans(now).map((w) => w.startMs) };
  }

  pickerDate(day) {
    const today = ApplianceModel.localDay(Date.now(), this.timeZone).date;
    if (day === 'today') return today;
    const [y, m, d] = today.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
  }

  applianceOffDates() {
    if (this.appliancePlanning) return [];
    const today = this.pickerDate('today');
    const stored = this.getStoreValue('applianceOffDays') || [];
    const dates = stored.filter((date) => date >= today);
    if (dates.length !== stored.length) this.setStoreValue('applianceOffDays', dates).catch(this.error);
    return dates;
  }

  async setApplianceDay(day, value) {
    const date = this.pickerDate(day);
    const dates = this.applianceOffDates().filter((x) => x !== date);
    if (value === 'unused') dates.push(date);
    await this.setStoreValue('applianceOffDays', dates);
    this.log(`Appliance ${day} (${date}) set to ${value}`);
    await this.updateAppliancePlanDisplay();
    this.notifyGrid();
  }

  planTokens(plan) {
    const round = (v) => (typeof v === 'number' ? Math.round(v * 10000) / 10000 : 0);
    const profile = this.getApplianceProfile();
    const now = Date.now();
    return {
      start_time: this.hhmm(plan.startMs),
      expected_end: this.hhmm(Math.max(plan.startMs, now) + (profile ? profile.durationMin * 60000 : 0)),
      wait: Math.max(0, Math.round((plan.startMs - now) / 60000)),
      cost: round(plan.cost),
      saving: plan.cost !== null && plan.costNow !== null ? round(plan.costNow - plan.cost) : 0,
    };
  }

  async planAppliance(time) {
    const hhmm = EvPlanner.parseTime(time);
    if (!hhmm) throw Error(this.homey.__('error_invalid_time', { time }));
    return this.planTokens(await this.planStartBy(this.nextLocalTime(hhmm)));
  }

  async planApplianceAt(time) {
    const hhmm = EvPlanner.parseTime(time);
    if (!hhmm) throw Error(this.homey.__('error_invalid_time', { time }));
    const at = this.nextLocalTime(hhmm);
    return this.planTokens(await this.setAppliancePlan({
      fixedStartMs: at, deadline: at, notified: false, createdMs: Date.now(),
    }));
  }

  async planApplianceBetween(from, to) {
    if (String(from ?? '').trim() === '') return this.planAppliance(TimeHelpers.parseClock(to) === 24 ? '00:00' : to);
    const fromH = TimeHelpers.parseClock(from);
    const toH = TimeHelpers.parseClock(to);
    if (fromH === null || fromH >= 24) throw Error(this.homey.__('error_invalid_time', { time: from }));
    if (toH === null) throw Error(this.homey.__('error_invalid_time', { time: to }));
    const window = ApplianceModel.startWindow(fromH, toH, Date.now(), this.timeZone);
    if (!window) throw Error(this.homey.__('error_invalid_time', { time: to }));
    return this.planTokens(await this.planStartBy(window.toMs, window.fromMs));
  }

  nextRun(now = Date.now()) {
    if (this.applianceModel && this.applianceModel.run) return { startMs: this.applianceModel.run.start, source: 'run' };
    if (this.appliancePlan && this.appliancePlan.startMs) return { startMs: this.appliancePlan.startMs, source: 'plan' };
    const window = this.windowPlans(now)[0];
    if (window) return { startMs: window.startMs, source: 'window' };
    const expected = this.isApplianceReady()
      ? ApplianceModel.nextExpectedStart(this.applianceModel, this.getApplianceProfile(), now, this.timeZone, (ms) => this.priceAt(ms), this.forecastDays())
      : null;
    return expected === null ? null : { startMs: expected, source: 'expected' };
  }

  noNextRunText() {
    return '-';
  }

  async updateAppliancePlanDisplay() {
    if (!this.applianceModel) return;
    const profile = this.getApplianceProfile();
    const { run } = this.applianceModel;
    const runMs = profile ? profile.durationMin * 60000 : 0;
    const now = Date.now();

    const nextRun = this.nextRun(now);
    let next = this.noNextRunText();
    if (nextRun) {
      const start = nextRun.startMs <= now ? this.homey.__('ev_now') : this.dayHhmm(nextRun.startMs);
      let end = (run ? run.start : Math.max(nextRun.startMs, now)) + runMs;
      if (run && end <= now) end = Math.floor(now / SLOT_MS) * SLOT_MS + SLOT_MS;
      next = profile ? `${start}–${this.hhmm(end)}` : start;
      if (nextRun.source === 'plan' && !(this.appliancePlan && this.appliancePlan.byReady)) next += ` · ${this.homey.__('appliance_by_flow')}`;
      else if (nextRun.source === 'window' && !this.appliancePlanning) next += ` · ${this.homey.__('appliance_by_advice')}`;
    }

    if (this.hasCapability('appliance_next_run')) await this.setCapability('appliance_next_run', next).catch(this.error);
    const off = this.applianceOffDates();
    for (const day of ['today', 'tomorrow']) {
      const value = off.includes(this.pickerDate(day)) ? 'unused' : 'auto';
      if (this.hasCapability(`appliance_${day}`)) await this.setCapability(`appliance_${day}`, value).catch(this.error);
    }
    await this.renderAppliancePlanCharts().catch(this.error);
  }

  renderAppliancePlanCharts() {
    return LoadSpread.run(this, 'applianceCharts', () => this.drawAppliancePlanCharts());
  }

  async drawAppliancePlanCharts() {
    const profile = this.getApplianceProfile();
    const periods = TimeHelpers.getUTCPeriods(this.timeZone);
    const now = Date.now();
    const nextRun = this.nextRun(now);
    const runStart = nextRun ? nextRun.startMs : null;
    const measured = new Map((this.applianceSlots || []).map((e) => [e.t, Math.round(e.kwh * 4000)]));
    const { currency } = MoneyUnit.get(this);
    const translations = { price: this.homey.__('price'), power: this.homey.__('power'), soc: this.homey.__('soc') };
    const curveW = this.applianceModel.run
      ? ApplianceModel.runningCurveW(this.applianceModel, profile, now) : profile && profile.curveW;
    const maxW = curveW ? Math.max(...curveW) : 2000;

    const render = async (startMs, endMs, isToday, image, chartProp) => {
      if (!image) return;
      const scheme = {};
      const count = Math.round((endMs - startMs) / SLOT_MS);
      for (let i = 0; i < count; i += 1) {
        const t = startMs + i * SLOT_MS;
        const entry = this.priceEntryAt(t);
        const price = this.priceAt(t);
        const idx = runStart === null || !curveW ? -1 : Math.floor((t - runStart) / SLOT_MS);
        const power = idx >= 0 && idx < curveW.length ? curveW[idx] : 0;
        const isFuture = t + SLOT_MS > now;
        scheme[i] = {
          price,
          power,
          duration: power > 0 ? 15 : 0,
          actualPower: t <= now ? (measured.get(t) || 0) : null,
          soc: null,
          isForecast: price === null || !!(entry && entry.isForecast),
          isFuture,
        };
      }
      this[chartProp] = await getChargeChart({ scheme: JSON.stringify(scheme) }, startMs, count, maxW, 0, 15, [], currency,
        translations, isToday, this.timeZone, true, false, false, false, 'appliance');
      await image.update().catch(this.error);
    };

    const todayStart = periods.todayStart.getTime();
    const tomorrowStart = periods.tomorrowStart.getTime();
    await render(todayStart, tomorrowStart, true, this.applianceTodayImage, 'chartApplianceToday');
    await render(tomorrowStart, periods.tomorrowEnd.getTime(), false, this.applianceTomorrowImage, 'chartApplianceTomorrow');
    const slotStart = Math.floor(now / SLOT_MS) * SLOT_MS;
    const intervalMs = (this.priceInterval || 60) * 60 * 1000;
    const pricesEnd = (this.groupPrices || []).reduce((end, p) => Math.max(end, new Date(p.time).getTime() + intervalMs), 0);
    const nextEnd = Math.min(slotStart + 48 * 3600000, Math.max(slotStart + 12 * 3600000, pricesEnd));
    await render(slotStart, nextEnd, true, this.applianceNextHoursImage, 'chartApplianceNextHours');
  }

  async onSettings({ oldSettings, newSettings, changedKeys }) {
    if (EnergyExclude.onlyHomeyEnergy(changedKeys)) return undefined;
    LoadSpread.urgent(this);
    if (changedKeys.includes('appliance_ready_by') || changedKeys.includes('appliance_plan_hours')) {
      if (ApplianceWindows.parseTimes(newSettings.appliance_ready_by) === null) {
        throw Error(this.homey.__('error_ready_by', { text: newSettings.appliance_ready_by }));
      }
      this.migrated = false;
    }
    if (changedKeys.includes('appliance_mode')) {
      this.driver.checkApplianceSource(newSettings, this);
      this.migrated = false;
    }
    return super.onSettings({ oldSettings, newSettings, changedKeys });
  }

  onDeleted() {
    const wasReady = this.isApplianceReady();
    this.applianceModel = null;
    super.onDeleted();
    if (wasReady) this.retrainGrid();
  }

  async flushStore() {
    await super.flushStore();
    await this.saveAppliance();
  }

  stopPolling() {
    super.stopPolling();
    if (this.applianceTimer) this.saveAppliance().catch(this.error);
    this.stopAppliance();
  }

}

const {
  _priceOrderKey, _groupPriceDevices, _groupPriceLogIds, refreshGroupPrices,
  _fetchInsightsPriceHistory, _fetchGroupPriceHistory, _findPriceEntryForSlot,
} = ChargeDeviceHelpers;
Object.assign(PowerDevice.prototype, {
  _priceOrderKey,
  _groupPriceDevices,
  _groupPriceLogIds,
  refreshGroupPrices,
  _fetchInsightsPriceHistory,
  _fetchGroupPriceHistory,
  _findPriceEntryForSlot,
});

module.exports = PowerDevice;
