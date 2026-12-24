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

const SolarCurtail = require('../strategies/SolarCurtail');
const GridConnection = require('./GridConnection');

const FAIL_BACKOFF_MS = 60 * 1000;
const FLOW_TRIGGER_MIN_MS = 30 * 1000;

const capObj = (source, cap) => (source && source.capabilitiesObj && source.capabilitiesObj[cap]) || null;
const setable = (source, cap) => {
  const o = capObj(source, cap);
  return !!o && o.setable !== false && (source.capabilities || []).includes(cap);
};

const modeFor = (setting, source) => {
  if (!setting || setting === 'off') return null;
  if (setting === 'flow') return 'flow';
  if (setable(source, 'target_power')) return 'power';
  if (setable(source, 'onoff')) return 'switch';
  return null;
};

const available = (homey, group) => {
  try {
    return homey.drivers.getDriver('solar').getDevices().some((d) => !d.isDeleted
      && Number(d.getSettings().tariff_update_group) === Number(group)
      && d.solarControl && d.solarControl.mode());
  } catch {
    return false;
  }
};

class SolarControl {
  constructor(device) {
    this.device = device;
    this.st = {};
    this.lastW = null;
    this.failTm = 0;
    this.flowTm = 0;
  }

  mode() {
    return modeFor(this.device.getSettings().curtailControl, this.device.sourceDevice);
  }

  get active() {
    return !!this.st.active;
  }

  solarW() {
    const d = this.device;
    return Math.max(0, (d.ds && d.getCapabilityValue(d.ds.cmap.measure_source)) || 0);
  }

  maxW() {
    const o = capObj(this.device.sourceDevice, 'target_power');
    if (o && Number(o.max) > 0) return Number(o.max);
    const d = this.device;
    return Math.max(Number(d.getSettings().peakPower) || 0, d.peakPowerAllTime || 0, this.solarW()) || 10000;
  }

  minW() {
    const o = capObj(this.device.sourceDevice, 'target_power');
    return o && Number(o.min) > 0 ? Number(o.min) : 0;
  }

  async tick(input) {
    if (this.busy) return;
    this.busy = true;
    try {
      await this.step(input);
    } finally {
      this.busy = false;
    }
  }

  async step({ gridW, totalSolarW }) {
    const d = this.device;
    const mode = this.mode();
    const now = Date.now();
    if (now - this.failTm < FAIL_BACKOFF_MS) return;
    if ((!mode || !this.st.active) && d.getStoreValue('curtailRestore')) {
      await this.restore(mode ? 'restart' : 'off').catch((err) => {
        this.failTm = now;
        d.error('[Curtail] release failed', err.message || err);
      });
      return;
    }
    if (!mode) {
      this.st = {};
      return;
    }
    const th = d.tariffHistory || {};
    const grid = GridConnection.gridDevice(d.homey);
    if (grid && typeof grid.isGridPowerStale === 'function' && grid.isGridPowerStale(now)) {
      this.st.since = null;
      this.st.freeSince = null;
      return;
    }
    const input = {
      now,
      solarW: this.solarW(),
      totalSolarW,
      gridW,
      importPrice: th.current,
      exportPrice: th.currentExport !== undefined ? th.currentExport : th.current,
      headroomW: grid && typeof grid.getExportMarginW === 'function' ? grid.getExportMarginW() : null,
      maxExportW: grid && typeof grid.getMaxExportW === 'function' ? grid.getMaxExportW() : null,
      fuseLimitW: grid && typeof grid.getFuseLimitW === 'function' ? grid.getFuseLimitW() : null,
      maxW: this.maxW(),
      potentialW: typeof d.forecastPowerAt === 'function' ? d.forecastPowerAt(now) : 0,
    };
    if (mode === 'switch') {
      const res = SolarCurtail.decideSwitch(input, this.st);
      if (!res.started && !res.released) return;
      await this.apply(mode, res.on ? null : 0, res);
      return;
    }
    const res = SolarCurtail.decidePower(input, this.st);
    if (res.released) {
      await this.apply(mode, null, res);
      return;
    }
    if (res.limitW === null) return;
    const limitW = res.limitW > 0 ? Math.max(this.minW(), res.limitW) : 0;
    if (!res.started && !SolarCurtail.shouldWrite(limitW, this.lastW, input.maxW)) return;
    if (mode === 'flow' && !res.started && now - this.flowTm < FLOW_TRIGGER_MIN_MS) return;
    await this.apply(mode, limitW, res);
  }

  async apply(mode, limitW, res) {
    const d = this.device;
    const src = d.sourceDevice;
    const released = limitW === null;
    try {
      if (mode === 'power') {
        if (!released && !d.getStoreValue('curtailRestore')) {
          const prevMode = setable(src, 'target_power_mode') ? capObj(src, 'target_power_mode').value : null;
          await d.setStoreValue('curtailRestore', { mode, prevMode });
        }
        if (!released && res.started && setable(src, 'target_power_mode')) {
          await src.setCapabilityValue({ capabilityId: 'target_power_mode', value: 'homey' });
        }
        await src.setCapabilityValue({ capabilityId: 'target_power', value: released ? this.maxW() : limitW });
        if (released) await this.restoreMode();
      } else if (mode === 'switch') {
        if (!released) await d.setStoreValue('curtailRestore', { mode });
        await src.setCapabilityValue({ capabilityId: 'onoff', value: released });
      } else if (!released) {
        await d.setStoreValue('curtailRestore', { mode });
      }
    } catch (err) {
      this.failTm = Date.now();
      if (mode === 'switch' && !released) this.st = {};
      d.error('[Curtail] write failed', err.message || err);
      return;
    }
    this.lastW = limitW;
    if (released) await d.setStoreValue('curtailRestore', null).catch((err) => d.error(err));
    await this.changed(limitW, res).catch((err) => d.error(err));
  }

  async restoreMode() {
    const d = this.device;
    const saved = d.getStoreValue('curtailRestore');
    const src = d.sourceDevice;
    if (saved && saved.prevMode && saved.prevMode !== 'homey' && setable(src, 'target_power_mode')) {
      await src.setCapabilityValue({ capabilityId: 'target_power_mode', value: saved.prevMode });
    }
  }

  async restore(why) {
    const d = this.device;
    const saved = d.getStoreValue('curtailRestore');
    if (!saved) return;
    if (why === 'stop' && saved.mode === 'flow') return;
    const src = d.sourceDevice;
    if (saved.mode !== 'flow' && !src) return;
    this.st = {};
    this.lastW = null;
    if (src) {
      if (saved.mode === 'power' && setable(src, 'target_power')) {
        await src.setCapabilityValue({ capabilityId: 'target_power', value: this.maxW() });
        await this.restoreMode();
      } else if (saved.mode === 'switch' && setable(src, 'onoff')) {
        await src.setCapabilityValue({ capabilityId: 'onoff', value: true });
      }
    }
    await d.setStoreValue('curtailRestore', null);
    d.log(`[Curtail] released (${why})`);
    if (why !== 'stop') await this.changed(null, { released: true }).catch((err) => d.error(err));
  }

  async changed(limitW, res) {
    const d = this.device;
    const now = Date.now();
    const active = limitW !== null;
    if (res.started || res.released) d.log(`[Curtail] ${active ? `on: ${limitW} W (${this.st.reason})` : 'off'}`);
    if (!d.manualCurtailment) await d.setCapabilityValue('alarm_power', active).catch((err) => d.error(err));
    if (!res.started && !res.released && now - this.flowTm < FLOW_TRIGGER_MIN_MS) return;
    this.flowTm = now;
    let app;
    try {
      ({ app } = d.homey);
    } catch {
      return;
    }
    if (!app || !app.trigger_solar_limit_changed) return;
    const reason = active ? d.homey.__(`solar_curtail_${this.st.reason || 'export'}`) : '';
    await app.trigger_solar_limit_changed(d, { limit: active ? limitW : Math.round(this.maxW()), curtailed: active, reason }, {});
  }
}

module.exports = SolarControl;
module.exports.available = available;
module.exports.modeFor = modeFor;
