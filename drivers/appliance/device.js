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

const NO_WINDOW_MS = 24 * 60 * 60 * 1000;
const WINDOW_SEARCH_MS = 8 * 24 * 60 * 60 * 1000;

class ApplianceDevice extends PowerDevice {

  async initAppliance() {
    await super.initAppliance();
    if (!this.isDestroyed) await this.linkSmartAppliance().catch(this.error);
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
    if (!this.smartCaps.ready) return;
    const capsObj = smart.capabilitiesObj || {};
    const roles = ['ready', 'remote'].filter((role) => this.smartCaps[role]);
    this.smartValues = Object.fromEntries(roles.map((role) => [role, (capsObj[this.smartCaps[role]] || {}).value]));
    this.smartReady = ApplianceCaps.readyOf(this.smartValues, this.smartCaps);
    if (!this.capabilityInstances) this.capabilityInstances = {};
    roles.forEach((role) => {
      this.capabilityInstances[`smart_${role}`] = smart.makeCapabilityInstance(this.smartCaps[role], (value) => this.onSmartValue(role, value).catch(this.error));
    });
    const since = Math.max(0, ...roles.map((role) => {
      const at = (capsObj[this.smartCaps[role]] || {}).lastUpdated;
      return at ? new Date(at).getTime() : 0;
    }));
    const last = this.applianceModel && this.applianceModel.runs[this.applianceModel.runs.length - 1];
    if (this.smartReady && !this.appliancePlan && !(last && last.end >= since)) await this.planWhenReady();
  }

  async onSmartValue(role, value) {
    this.smartValues = { ...this.smartValues, [role]: value };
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
