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

const NO_WINDOW_MS = 24 * 60 * 60 * 1000;
const DEFAULT_DURATION_MIN = 120;
const SLOT_MIN = 15;
const WINDOW_SEARCH_MS = 8 * 24 * 60 * 60 * 1000;

class ApplianceDevice extends PowerDevice {

  get estimated() {
    return this.driver.constructor.estimated(this.getSettings());
  }

  async initAppliance() {
    await super.initAppliance();
    if (this.isDestroyed) return;
    await this.linkSmartAppliance().catch(this.error);
  }

  async bootstrapAppliance() {
    if (!this.estimated) return super.bootstrapAppliance();
    if (this.applianceModel) this.applianceModel.bootstrapped = ApplianceModel.BOOTSTRAP_VERSION;
    return this.saveAppliance();
  }

  isApplianceReady() {
    return !!this.getApplianceProfile();
  }

  estimatedProfile() {
    const kwh = Number(this.getSettings().appliance_kwh) || 1;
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

  estimatedPowerW() {
    if (!ApplianceCaps.isRunningValue((this.smartValues || {}).running)) return 0;
    const profile = this.getApplianceProfile();
    return profile ? Math.round((profile.kwh * 60000) / profile.durationMin) : 0;
  }

  async sampleAppliance() {
    if (this.estimated && this.applianceModel && !this.isDestroyed && this.initReady) {
      const watt = this.estimatedPowerW();
      await this.setCapability(this.ds.cmap.measure_source, watt).catch(this.error);
      await this.updateMeterFromMeasure(watt).catch(this.error);
    }
    return super.sampleAppliance();
  }

  async linkSmartAppliance() {
    this.smartCaps = {};
    this.smartReady = null;
    const id = this.getSettings().appliance_device_id;
    let api;
    try {
      api = this.homey.app.api;
    } catch {
    }
    if (!api || !id) return;
    const smart = await api.devices.getDevice({ id, $cache: false }).catch(() => null);
    if (!smart) {
      this.log('Smart appliance not found:', id);
      return;
    }
    this.smartDevice = smart;
    const chosen = this.getStoreValue('applianceCaps');
    this.smartCaps = ApplianceCaps.resolveApplianceCaps(smart, chosen && chosen.deviceId === smart.id ? chosen.caps : {});
    this.log(`Smart appliance linked: ${smart.name}, used:`, this.smartCaps);
    const capsObj = smart.capabilitiesObj || {};
    const roles = ['ready', 'remote', 'running', 'timeLeft'].filter((role) => this.smartCaps[role]);
    this.smartValues = Object.fromEntries(roles.map((role) => [role, (capsObj[this.smartCaps[role]] || {}).value]));
    this.smartReady = ApplianceCaps.readyOf(this.smartValues, this.smartCaps);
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
    if (this.smartReady && !this.appliancePlan && !(last && last.end >= since)) await this.planWhenReady();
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
    this.log(`Smart appliance ${ready ? 'ready' : 'not ready'}:`, this.smartValues);
    if (ready) {
      if (!this.appliancePlan) await this.planWhenReady();
      return;
    }
    const plan = this.appliancePlan;
    if (plan && plan.byReady && !plan.notified && !(this.applianceModel && this.applianceModel.run)) await this.setAppliancePlan(null);
  }

  async onSmartRunning(wasRunning) {
    const running = ApplianceCaps.isRunningValue(this.smartValues.running);
    if (running && !wasRunning) this.smartRunStart = Date.now();
    const minutes = ApplianceCaps.minutesOf(this.smartValues.timeLeft);
    if (running && minutes && this.smartRunStart && Date.now() - this.smartRunStart < 10 * 60000) {
      const total = Math.round(minutes + (Date.now() - this.smartRunStart) / 60000);
      if (total !== this.getStoreValue('smartDurationMin')) await this.setStoreValue('smartDurationMin', total).catch(this.error);
    }
    if (running !== wasRunning) this.log(`Smart appliance ${running ? 'running' : 'stopped'}:`, this.smartValues);
  }

  readyWindow(now = Date.now()) {
    if (!this.applianceWindows || !this.applianceWindows.length) return { fromMs: now, toMs: now + NO_WINDOW_MS };
    return ApplianceWindows.occurrences(this.applianceWindows, now, now + WINDOW_SEARCH_MS, this.timeZone)
      .find((w) => w.toMs > now) || null;
  }

  async planWhenReady() {
    if (!this.applianceModel || this.applianceModel.run || !this.getApplianceProfile()) return;
    const now = Date.now();
    const w = this.readyWindow(now);
    if (!w) return;
    await this.planStartBy(w.toMs, Math.max(now, w.fromMs));
    if (this.appliancePlan) {
      this.appliancePlan.byReady = true;
      await this.setStoreValue('appliancePlan', this.appliancePlan).catch(this.error);
    }
  }

  windowPlans(now, endMs) {
    if (this.smartCaps && this.smartCaps.ready) return [];
    return super.windowPlans(now, endMs);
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
    return this.smartStartError || super.deviceWarning();
  }

}

module.exports = ApplianceDevice;
