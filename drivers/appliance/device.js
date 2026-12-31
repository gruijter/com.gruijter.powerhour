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

const PowerDevice = require('../power/device');
const ApplianceCaps = require('../../lib/helpers/ApplianceCaps');
const ApplianceWindows = require('../../lib/strategies/ApplianceWindows');
const ApplianceModel = require('../../lib/strategies/ApplianceModel');
const EnergyLoads = require('../../lib/helpers/EnergyLoads');
const LoadSpread = require('../../lib/helpers/LoadSpread');
const { ownDeviceIds } = require('../../lib/helpers/FlowScan');

const HOUR_MS = 60 * 60 * 1000;
const DEFAULT_MAX_HOURS = 12;
const DEFAULT_DURATION_MIN = 120;
const SLOT_MIN = 15;
const SLOT_MS = SLOT_MIN * 60000;
const BASE_MS = 45 * 60000;
const MIN_COVER = 0.8;
const LOAD_SAMPLE_MS = 5 * 60000;
const LOAD_KEEP_MS = 6 * 60 * 60000;
const STOP_BLOCK_MS = 10 * 60000;
const LINK_RETRY_MS = 60000;
const LINK_RETRY_MAX_MS = 10 * 60000;

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : null;
};

class ApplianceDevice extends PowerDevice {

  get estimated() {
    return this.driver.constructor.estimated(this.getSettings());
  }

  async initAppliance() {
    await super.initAppliance();
    if (this.isDestroyed) return;
    await this.linkSmartAppliance().catch(this.error);
    if (!this.isDestroyed && this.applianceModel) await this.updateAppliancePlanDisplay().catch(this.error);
  }

  async bootstrapAppliance(attempt = 0) {
    if (!this.estimated) return super.bootstrapAppliance(attempt);
    if (this.applianceModel) this.applianceModel.bootstrapped = ApplianceModel.BOOTSTRAP_VERSION;
    return this.saveAppliance();
  }

  async onApplianceSourceChanged() {
    await this.unsetStoreValue('smartDurationMin').catch(this.error);
  }

  isApplianceReady() {
    return !!this.getApplianceProfile();
  }

  estimatedProfile() {
    const fromGrid = ((this.applianceModel && this.applianceModel.runs) || []).filter((r) => r.fromGrid);
    const kwh = fromGrid.length
      ? Math.round((fromGrid.reduce((a, r) => a + r.kwh.reduce((b, v) => b + v, 0), 0) / fromGrid.length) * 1000) / 1000
      : Number(this.getSettings().appliance_kwh) || 1;
    const durationMin = Math.round(this.getStoreValue('smartDurationMin') || DEFAULT_DURATION_MIN);
    const slots = Math.max(1, Math.ceil(durationMin / SLOT_MIN));
    const curveKwh = new Array(slots).fill(kwh / slots);
    return {
      coarse: false,
      runs: 0,
      basis: [],
      kwh,
      durationMin,
      fullMin: durationMin,
      shortestMin: durationMin,
      peakW: Math.round((kwh * 60000) / durationMin),
      curveKwh,
      curveW: curveKwh.map((v) => Math.round(v * 4000)),
      endHoldMin: null,
    };
  }

  getApplianceProfile() {
    const learned = super.getApplianceProfile();
    if (learned || !this.estimated) return learned;
    return this.estimatedProfile();
  }

  estimatedPowerW(now = Date.now()) {
    if (!ApplianceCaps.isRunningValue((this.smartValues || {}).running)) return 0;
    const profile = this.getApplianceProfile();
    if (!profile) return 0;
    const flat = Math.round((profile.kwh * 60000) / profile.durationMin);
    if (!profile.runs || !this.smartRunStart) return flat;
    const w = profile.curveW[Math.floor((now - this.smartRunStart) / SLOT_MS)];
    return typeof w === 'number' ? Math.max(w, 1) : flat;
  }

  gridHistory() {
    try {
      return this.homey.drivers.getDriver('grid').getDevices()
        .map((dev) => dev.powerHistory).find((h) => Array.isArray(h) && h.length) || null;
    } catch {
      return null;
    }
  }

  otherPbthDevices() {
    const devices = (id) => {
      try {
        return this.homey.drivers.getDriver(id).getDevices();
      } catch {
        return [];
      }
    };
    return ['power', 'appliance'].flatMap(devices)
      .filter((dev) => dev !== this && !dev.estimated && typeof dev.getAvgPower === 'function');
  }

  async sampleLoads(now = Date.now()) {
    if (this.loadSampling || now - (this.loadSampleTm || 0) < LOAD_SAMPLE_MS - 30000) return;
    let api;
    try {
      ({ api } = this.homey.app);
    } catch {
    }
    if (!api || !api.energy) return;
    this.loadSampling = true;
    this.loadSampleTm = now;
    try {
      const skip = ownDeviceIds(this.homey);
      skip.add(this.getSettings().appliance_device_id);
      const { w, ids } = await EnergyLoads.liveLoadW(api, skip);
      const pbth = this.otherPbthDevices()
        .filter((dev) => !ids.has(dev.getSettings().homey_device_id))
        .reduce((sum, dev) => sum + (dev.getAvgPower(now - LOAD_SAMPLE_MS, now) || 0), 0);
      this.loadSamples = [...(this.loadSamples || []).filter((e) => e.t >= now - LOAD_KEEP_MS), { t: now, w: Math.round(w + pbth) }];
    } finally {
      this.loadSampling = false;
    }
  }

  knownLoadAt(ms) {
    let best = null;
    (this.loadSamples || []).forEach((e) => {
      if (Math.abs(e.t - ms) <= LOAD_SAMPLE_MS && (!best || Math.abs(e.t - ms) < Math.abs(best.t - ms))) best = e;
    });
    return best ? best.w : null;
  }

  gridRunKwh(run, history = this.gridHistory()) {
    if (!history) return null;
    const rest = history.filter((e) => typeof e.power === 'number' && e.time >= run.start - BASE_MS && e.time < run.end + SLOT_MS)
      .map((e) => ({ t: e.time, known: this.knownLoadAt(e.time), home: e.power }))
      .filter((e) => e.known !== null)
      .map((e) => ({ t: e.t, w: e.home - e.known }));
    const base = median(rest.filter((e) => e.t < run.start).map((e) => e.w));
    if (base === null) return null;
    const limits = ApplianceCaps.typical(this.smartDevice);
    let covered = 0;
    const kwh = run.kwh.map((v, i) => {
      const from = run.start + i * SLOT_MS;
      const to = Math.min(from + SLOT_MS, Math.max(run.end, from + 60000));
      const values = rest.filter((e) => e.t >= from && e.t < to).map((e) => e.w);
      if (!values.length) return v;
      covered += 1;
      const w = Math.min(limits.maxW, Math.max(0, values.reduce((a, x) => a + x, 0) / values.length - base));
      return Math.round(((w * (to - from)) / 3600000000) * 10000) / 10000;
    });
    const total = kwh.reduce((a, v) => a + v, 0);
    if (covered < MIN_COVER * run.kwh.length || total < limits.minKwh || total > limits.maxKwh) return null;
    return kwh;
  }

  async onApplianceStarted(t) {
    this.smartEnded = false;
    return super.onApplianceStarted(t);
  }

  async onApplianceFinished(run) {
    this.smartEnded = false;
    if (this.estimated && run) {
      const kwh = this.gridRunKwh(run);
      if (kwh) {
        run.kwh = kwh;
        run.fromGrid = true;
        this.applianceProfileCache = null;
        this.log('Program curve from grid meter:', kwh.map((v) => Math.round(v * 4000)).join(' '), 'W');
      } else this.log('Program curve from grid meter: no grid data or not usual for this appliance, estimate kept');
    }
    return super.onApplianceFinished(run);
  }

  async sampleAppliance() {
    if (this.estimated && this.applianceModel && !this.isDestroyed && this.initReady) {
      const watt = this.estimatedPowerW();
      await this.setCapability(this.ds.cmap.measure_source, watt).catch(this.error);
      await this.updateMeterFromMeasure(watt).catch(this.error);
      this.sampleLoads().catch(this.error);
    }
    return super.sampleAppliance();
  }

  stopAppliance() {
    super.stopAppliance();
    if (this.linkRetryTimer) this.homey.clearTimeout(this.linkRetryTimer);
    this.linkRetryTimer = null;
  }

  retryLink() {
    if (this.isDestroyed || this.linkRetryTimer) return;
    this.linkRetries = (this.linkRetries || 0) + 1;
    this.linkRetryTimer = this.homey.setTimeout(() => {
      this.linkRetryTimer = null;
      if (this.isDestroyed || !this.applianceModel) return;
      this.linkSmartAppliance().then(() => this.updateAppliancePlanDisplay()).catch(this.error);
    }, Math.min(LINK_RETRY_MAX_MS, this.linkRetries * LINK_RETRY_MS));
  }

  async setLinkWarning(text) {
    if ((this.smartLinkError || null) === text) return;
    this.smartLinkError = text;
    await this.updateWarning().catch(this.error);
  }

  async linkSmartAppliance() {
    this.smartCaps = {};
    this.smartReady = null;
    this.smartDevice = null;
    this.smartStartError = null;
    const id = this.getSettings().appliance_device_id;
    if (!id) return;
    let api;
    try {
      api = this.homey.app.api;
    } catch {
    }
    if (!api) {
      this.retryLink();
      return;
    }
    let smart;
    try {
      smart = await api.devices.getDevice({ id, $cache: false });
    } catch (err) {
      this.log('Smart appliance not reachable:', id, err.message);
    }
    if (!smart) {
      this.retryLink();
      await this.setLinkWarning(`${this.homey.__('error_device_not_found')}: ${this.getSettings().appliance_device_name || id}`);
      return;
    }
    this.linkRetries = 0;
    this.smartDevice = smart;
    const chosen = this.getStoreValue('applianceCaps');
    this.smartCaps = ApplianceCaps.resolveApplianceCaps(smart, chosen && chosen.deviceId === smart.id ? chosen.caps : {});
    this.log(`Smart appliance linked: ${smart.name}, used:`, this.smartCaps);
    const capsObj = smart.capabilitiesObj || {};
    const roles = ['ready', 'remote', 'running', 'timeLeft'].filter((role) => this.smartCaps[role]);
    this.smartValues = Object.fromEntries(roles.map((role) => [role, (capsObj[this.smartCaps[role]] || {}).value]));
    this.smartReady = ApplianceCaps.readyOf(this.smartValues, this.smartCaps);
    await this.setLinkWarning(this.estimated && !this.smartCaps.running ? this.homey.__('appliance_no_running') : null);
    if (!this.capabilityInstances) this.capabilityInstances = {};
    [...new Set(roles.map((role) => this.smartCaps[role]))].forEach((capId) => {
      const mine = roles.filter((role) => this.smartCaps[role] === capId);
      this.capabilityInstances[`smart_${capId}`] = smart.makeCapabilityInstance(capId, (value) => this.onSmartValues(mine, value).catch(this.error));
    });
    if (!this.smartCaps.ready) return;
    const since = Math.max(0, ...roles.map((role) => {
      const at = (capsObj[this.smartCaps[role]] || {}).lastUpdated;
      return at ? new Date(at).getTime() : 0;
    }));
    const last = this.applianceModel && this.applianceModel.runs[this.applianceModel.runs.length - 1];
    const plan = this.appliancePlan;
    const replan = !plan || (plan.byReady && !plan.notified);
    if (this.smartReady && replan && !(last && last.end >= since)) await this.planWhenReady();
  }

  async onSmartValues(roles, value) {
    const wasRunning = ApplianceCaps.isRunningValue((this.smartValues || {}).running);
    this.smartValues = { ...this.smartValues, ...Object.fromEntries(roles.map((role) => [role, value])) };
    if (roles.some((role) => ['running', 'timeLeft'].includes(role))) await this.onSmartRunning(wasRunning);
    if (roles.some((role) => ['ready', 'remote'].includes(role))) await this.onSmartReady();
  }

  async onSmartReady() {
    const ready = ApplianceCaps.readyOf(this.smartValues, this.smartCaps);
    if (ready === null || ready === this.smartReady) return;
    this.smartReady = ready;
    LoadSpread.urgent(this);
    this.log(`Smart appliance ${ready ? 'ready' : 'not ready'}:`, this.smartValues);
    if (!ready) await this.updateAppliancePlanDisplay().catch(this.error);
    if (ready) {
      if (!this.appliancePlan) await this.planWhenReady();
      return;
    }
    const plan = this.appliancePlan;
    if (plan && plan.byReady && !plan.notified && !(this.applianceModel && this.applianceModel.run)) await this.setAppliancePlan(null);
  }

  smartEndedNow() {
    return !!this.smartEnded && !this.smartRunningNow();
  }

  smartRunningNow() {
    return ApplianceCaps.isRunningValue((this.smartValues || {}).running);
  }

  async startSmartRun(t) {
    if (!this.applianceModel || this.isDestroyed || !this.initReady || this.applianceModel.run) return;
    const meterKwh = this.getCapabilityValue(this.ds.cmap.meter_source);
    const { model, event } = ApplianceModel.startRun(this.applianceModel, { t, meterKwh, deadlineFor: this.applianceDeadlineFor() });
    if (!event) return;
    this.applianceModel = model;
    await this.onApplianceStarted(t);
    await this.saveAppliance();
    this.notifyGrid();
    await this.updateAppliancePlanDisplay();
  }

  async cancelSmartRun(t) {
    if (!this.applianceModel || this.isDestroyed || !this.initReady) return;
    this.smartStopTm = t;
    const { model, cancelled } = ApplianceModel.cancelRun(this.applianceModel);
    if (!cancelled) return;
    this.applianceModel = model;
    this.log('Appliance program cancelled');
    await this.saveAppliance();
    this.notifyGrid();
    await this.updateAppliancePlanDisplay();
  }

  smartBlocksStart(t = Date.now()) {
    return !!this.smartStopTm && t - this.smartStopTm < STOP_BLOCK_MS;
  }

  async onSmartRunning(wasRunning) {
    const running = ApplianceCaps.isRunningValue(this.smartValues.running);
    if (running) this.smartEnded = false;
    if (running && !wasRunning) {
      const live = this.applianceModel && this.applianceModel.run;
      this.smartRunStart = live ? live.start : Date.now();
      await this.startSmartRun(this.smartRunStart).catch(this.error);
    }
    if (!running && wasRunning) {
      LoadSpread.urgent(this);
      await this.cancelSmartRun(Date.now()).catch(this.error);
      this.smartEnded = !!(this.applianceModel && this.applianceModel.run) && ApplianceCaps.isEndValue(this.smartValues.running);
      if (this.smartEnded) this.log('Smart appliance reports the program ended: run ends once power is low');
    }
    const minutes = ApplianceCaps.minutesOf(this.smartValues.timeLeft);
    if (running && minutes && this.smartRunStart && Date.now() - this.smartRunStart < 10 * 60000) {
      const total = Math.round(minutes + (Date.now() - this.smartRunStart) / 60000);
      if (total !== this.getStoreValue('smartDurationMin')) await this.setStoreValue('smartDurationMin', total).catch(this.error);
    }
    if (running !== wasRunning) this.log(`Smart appliance ${running ? 'running' : 'stopped'}:`, this.smartValues);
  }

  readyWindow(now = Date.now()) {
    const profile = this.getApplianceProfile();
    const runMs = profile ? profile.durationMin * 60000 : 0;
    const settings = this.getSettings();
    const times = ApplianceWindows.parseTimes(settings.smart_ready_by) || [];
    const finish = times.length
      ? ApplianceWindows.nextTime(times, now + runMs, this.timeZone)
      : now + (Number(settings.smart_max_hours) || DEFAULT_MAX_HOURS) * HOUR_MS;
    if (!finish) return null;
    return { fromMs: now, toMs: Math.max(now, finish - runMs) };
  }

  async planWhenReady() {
    if (!this.applianceModel || this.applianceModel.run || !this.getApplianceProfile()) return;
    const now = Date.now();
    const w = this.readyWindow(now);
    if (!w) return;
    await this.planStartBy(w.toMs, Math.max(now, w.fromMs), { byReady: true });
  }

  noNextRunText() {
    return this.smartCaps && this.smartCaps.ready && this.smartReady === false ? this.homey.__('appliance_not_ready') : super.noNextRunText();
  }

  windowPlans() {
    return [];
  }

  async triggerTimeToStart(tokens, t) {
    const minute = Math.floor(t / 60000);
    const first = this.timeToStartMinute !== minute;
    await super.triggerTimeToStart(tokens, t);
    if (first) await this.smartStart().catch(this.error);
  }

  async smartStart() {
    const cap = this.smartCaps && this.smartCaps.start;
    if (!this.getSettings().smart_start || !cap || !this.smartDevice) return;
    if (this.smartCaps.ready && this.smartReady === false) {
      this.log('Smart start skipped: appliance not ready');
      return;
    }
    const value = ApplianceCaps.startValue((this.smartDevice.capabilitiesObj || {})[cap]);
    if (value === null) return;
    this.log(`Smart start: ${cap} = ${value}`);
    this.smartStartError = null;
    try {
      await this.smartDevice.setCapabilityValue({ capabilityId: cap, value });
    } catch (err) {
      this.error('Smart start failed:', err.message);
      this.smartStartError = this.homey.__('appliance_start_failed', { error: err.message });
    }
    await this.updateWarning().catch(this.error);
  }

  deviceWarning() {
    return this.smartStartError || this.smartLinkError || super.deviceWarning();
  }

}

module.exports = ApplianceDevice;
