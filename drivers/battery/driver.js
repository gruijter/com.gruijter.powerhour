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

const GenericDriver = require('../../lib/genericDeviceDrivers/generic_bat_driver');
const EnergyPollingHelper = require('../../lib/helpers/EnergyPollingHelper');
const PairSetup = require('../../lib/helpers/PairSetup');
const SourceCaps = require('../../lib/helpers/SourceCaps');
const BatteryHistory = require('../../lib/helpers/BatteryHistory');
const BatteryControl = require('../../lib/strategies/BatteryControl');
const FuseGuard = require('../../lib/strategies/FuseGuard');
const LoadSpread = require('../../lib/helpers/LoadSpread');
const SettingsView = require('../../lib/helpers/SettingsView');

const XOM_MIRROR_MS = 15 * 60 * 1000;
const BUILTIN_MIN_LOAD_W = 50;
const EV_REPLAN_DELAY_MS = 2000;
const SURPLUS_MODES = ['smart', 'self_consumption', 'xom'];
const WEAR_END_OF_LIFE = 0.7;
const MIN_PROFIT_SHARE = 0.1;
const PEAK_RESERVE_PCT = 10;
const PROPOSAL_WAIT_MS = 10000;
const HISTORY_CACHE_MS = 60 * 1000;
const MIN_SPEC_W = 100;

const STEPS = [
  { id: 'device', ids: [], roles: true },
  { id: 'device_meters', ids: [], roles: true },
  { id: 'battery', ids: ['batCapacity', 'chargePower', 'dischargePower', 'batteryPhase'], repairOnlyIds: ['batteryPhase'] },
  { id: 'control', ids: ['batteryControl', 'calibrateDays'], repairOnlyIds: ['calibrateDays'] },
  { id: 'wear', ids: ['wearCalc', 'wearPurchasePrice', 'wearCycles', 'wearCost', 'minProfit'], repairOnly: true },
  { id: 'price', ids: ['tariff_update_group'] },
  { id: 'plan', ids: ['selfUseGrid', 'dischargeToEv', 'groupPlan', 'batterySplit'], repairOnly: true },
  { id: 'grid_limits', ids: ['fuseProtection', 'peakShaving', 'peakReservePct'], repairOnly: true },
  {
    id: 'advanced',
    ids: ['tariff_type', 'precisePlanning', 'chartShowPower', 'chartShowSoc', 'chartShowExportPrice', 'chartShowLegend'],
    repairOnly: true,
  },
];

const driverSpecifics = {
  driverId: 'battery',
  sourceCapGroups: [
    {
      soc: 'measure_battery_soc', power: 'measure_battery_power', invertPower: true,
    },
    {
      soc: 'battery_capacity', power: 'measure_power.battery', invertPower: true,
    },
    {
      soc: 'measure_battery', power: 'measure_power.battery', invertPower: true,
    },
    {
      soc: 'measure_battery', chargePower: 'measure_power.batt_in', dischargePower: 'measure_power.batt_out',
    },
    {
      soc: 'measure_battery', chargePower: 'to_battery_capability', dischargePower: 'from_battery_capability',
    },
    {
      soc: 'measure_percentage.bat_soc', power: 'measure_power.battery', invertPower: true,
    },
    {
      soc: 'measure_percentage.battery1', power: 'measure_power.battery1', invertPower: true,
    },
    {
      soc: 'measure_battery', power: 'measure_power', invertPower: true,
    },
  ],
  deviceCapabilities: [
    'measure_watt_avg', 'meter_kwh_stored',
    'meter_kwh_charging', 'meter_kwh_discharging',
    'meter_money_last_day', 'meter_money_this_day',
    'meter_money_last_month', 'meter_money_this_month',
    'meter_money_last_year', 'meter_money_this_year',
    'meter_tariff',
    'meter_power_hidden',
  ],
  setup: {
    settings: STEPS.flatMap((st) => st.ids),
    steps: STEPS,
    calcInputs: ['wearCalc', 'batCapacity', 'wearPurchasePrice', 'wearCycles'],
    match: {
      classes: ['battery'],
      energy: (energy) => !!(energy.meterPowerImportedCapability || energy.meterPowerExportedCapability),
    },
  },
  chartImages: [
    {
      id: 'todayChargeChart', prop: 'todayChargeImage', chartProp: 'chartTodayCharge', titleKey: 'today',
    },
    {
      id: 'tomorrowChargeChart', prop: 'tomorrowChargeImage', chartProp: 'chartTomorrowCharge', titleKey: 'tomorrow',
    },
    {
      id: 'nextHoursChargeChart', prop: 'nextHoursChargeImage', chartProp: 'chartNextHoursCharge', titleKey: 'nextHours',
    },
    {
      id: 'yesterdayChargeChart', prop: 'yesterdayChargeImage', chartProp: 'chartYesterdayCharge', titleKey: 'yesterday',
    },
    {
      id: 'efficiencyChart', prop: 'efficiencyImage', chartProp: 'chartEfficiency', titleKey: 'chart_eff.title',
    },
  ],
};

class BatteryDriver extends GenericDriver {

  async onInit() {
    this.ds = driverSpecifics;
    await super.onInit().catch(this.error);
  }

  async onEnergyReport(report) {
    const gridW = await EnergyPollingHelper.gridPowerW(report);
    if (!Number.isFinite(gridW)) return;
    this.getDevices().forEach((device) => {
      device.currentGridPower = gridW;
    });
    const now = Date.now();
    const last = this.energyTick || { gridW: null, tm: 0 };
    if (gridW === last.gridW && (now - last.tm) <= 10000) return;
    this.energyTick = { gridW, tm: now };
    await this.processEnergyLogic(gridW, last.tm > 0 ? (now - last.tm) / 1000 : EnergyPollingHelper.intervalSeconds);
  }

  async processEnergyLogic(cumulativePower, interval) {
    let app;
    try {
      app = this.homey.app;
    } catch {
      return;
    }
    const xomSettings = app.xomSettings || this.homey.settings.get('xomSettings') || {};
    const { smoothing = 50, minLoad = 50 } = xomSettings;
    const samples = Math.max(1, Math.round((smoothing / 100) * (120 / Math.max(1, interval))));
    this.mirrorXomTarget(Date.now());

    const devices = this.getDevices();
    const flowDevices = devices.filter((d) => !(typeof d.isXomControlled === 'function' && d.isXomControlled()));
    const x = this.xomAimW(flowDevices, cumulativePower, (d) => d.xomTargetPower || 0);

    // eslint-disable-next-line global-require
    const XomSplit = require('../../lib/strategies/XomSplit');
    const splits = XomSplit.split({
      devices: flowDevices,
      cumulativePower,
      x,
      minLoad,
      strategy: this.splitStrategy(flowDevices),
    });

    const promises = flowDevices.map((device) => {
      const split = splits.find((info) => info.id === device.getData().id);
      return device.triggerXOMFlow(split, samples, x, smoothing, minLoad, cumulativePower);
    });
    await Promise.all(promises);
    await this.controlTick(devices, cumulativePower);
  }

  solarStorage(startMs, endMs) {
    const list = this.getDevices().filter((d) => SURPLUS_MODES.includes(d.getBatteryMode()) && d.latestPlan)
      .map((d) => d.solarStorageSeries(startMs, endMs)).filter((b) => b.capKwh > 0);
    if (!list.length) return null;
    const capKwh = list.reduce((a, b) => a + b.capKwh, 0);
    const weighted = (k) => list.reduce((a, b) => a + b.capKwh * b[k], 0) / capKwh;
    return {
      capKwh,
      effC: weighted('effC'),
      effD: weighted('effD'),
      cycleCost: Math.min(...list.map((b) => b.cycleCost)),
      room: list[0].room.map((_, q) => {
        const vals = list.map((b) => b.room[q]).filter((v) => typeof v === 'number');
        return vals.length ? vals.reduce((a, v) => a + v, 0) : null;
      }),
      store: list[0].store.map((_, q) => list.some((b) => b.store[q])),
    };
  }

  replanEvChargers(from = null) {
    this.homey.clearTimeout(this.evReplanTimer);
    if (LoadSpread.isUrgent(from)) this.evReplanUrgent = true;
    this.evReplanTimer = this.homey.setTimeout(() => {
      const urgent = this.evReplanUrgent;
      this.evReplanUrgent = false;
      try {
        this.homey.drivers.getDriver('evCharger').getDevices()
          .forEach((d) => {
            if (urgent) LoadSpread.urgent(d);
            if (d.updatePlan) d.updatePlan().catch((err) => d.error(err));
          });
      } catch {
      }
    }, EV_REPLAN_DELAY_MS);
  }

  groupDevices() {
    return this.getDevices().filter((d) => typeof d.inGroup === 'function' && d.inGroup());
  }

  async setGroupMode(mode, reason, until, origin) {
    const group = this.groupDevices();
    if (origin && !group.includes(origin)) group.push(origin);
    this.log(`[Bat Control] Group mode ${mode} for ${group.map((d) => d.getName()).join(', ')} (${reason})`);
    for (const d of group) {
      await d.setBatteryMode(mode, reason, 0, { sync: false, until }).catch((err) => d.error(err));
    }
  }

  leadsGroup(device) {
    const group = this.byId(this.groupDevices());
    return !group.includes(device) || group[0] === device;
  }

  async syncMinProfit(origin, minProfit) {
    const group = this.groupDevices();
    if (!group.includes(origin)) return false;
    for (const d of this.getDevices().filter((x) => !group.includes(x) && x.getStoreValue('minProfitChanged'))) {
      await d.setStoreValue('minProfitChanged', false).catch((err) => d.error(err));
    }
    const others = group.filter((x) => x !== origin && x.getSettings().minProfit !== minProfit);
    for (const d of others) await d.adoptMinProfit(minProfit);
    return others.length > 0;
  }

  xomW() {
    const xs = this.homey.app.xomSettings || this.homey.settings.get('xomSettings') || {};
    if (xs.x !== undefined && xs.x !== null && Number.isFinite(Number(xs.x))) return Number(xs.x);
    const first = this.getDevices()[0];
    return first ? Number(first.getSettings().xomTarget) || 0 : 0;
  }

  exportCapW() {
    // eslint-disable-next-line global-require
    const grid = require('../../lib/helpers/GridConnection').gridDevice(this.homey);
    return grid && typeof grid.getMaxExportW === 'function' ? grid.getMaxExportW() : null;
  }

  xomAimW(devices, gridW, powerOf) {
    const capW = this.exportCapW();
    const baseW = capW === null ? this.xomW() : Math.max(this.xomW(), -capW);
    if (!devices.length || devices.every((d) => d.getSettings().dischargeToEv !== false)) return baseW;
    let evW = 0;
    try {
      evW = this.homey.drivers.getDriver('evCharger').getDevices()
        .reduce((a, d) => a + Math.max(0, Number(d.getCapabilityValue('measure_watt_avg')) || 0), 0);
    } catch {
      return baseW;
    }
    const needW = devices.reduce((a, d) => a + powerOf(d), 0) - (gridW - baseW);
    return needW >= 0 ? baseW : baseW + Math.min(evW, -needW);
  }

  setXomTargetFromSetting(value, origin) {
    const x = Number(value) || 0;
    const xs = { ...(this.homey.app.xomSettings || this.homey.settings.get('xomSettings') || {}), x };
    this.homey.settings.set('xomSettings', xs);
    this.homey.app.xomSettings = xs;
    this.xomFlowTm = null;
    this.getDevices().filter((d) => d !== origin && Number(d.getSettings().xomTarget) !== x).forEach((d) => {
      d.setSettings({ xomTarget: x }).catch((err) => d.error(err));
    });
  }

  onXomFlow() {
    this.xomFlowTm = Date.now();
  }

  mirrorXomTarget(now) {
    if (!this.xomFlowTm || now - this.xomFlowTm < XOM_MIRROR_MS) return;
    this.xomFlowTm = null;
    const x = this.xomW();
    this.getDevices().filter((d) => Number(d.getSettings().xomTarget) !== x).forEach((d) => {
      d.setSettings({ xomTarget: x }).catch((err) => d.error(err));
    });
  }

  async calibrationTick(devices, now) {
    const ready = devices.filter((d) => typeof d.calibrationReady === 'function' && d.initReady && d.calibrationReady());
    if (!ready.length) return;
    const limit = Math.max(1, Math.floor(ready.length / 2));
    let running = ready.filter((d) => d.calibration && d.calibration.phase).length;
    const due = ready.filter((d) => d.calibrationDue(now))
      .sort((a, b) => Number(b.calibration.requested) - Number(a.calibration.requested) || a.calibration.lastTm - b.calibration.lastTm);
    for (const d of due) {
      if (running >= limit) return;
      if (await d.startCalibration(now).catch((err) => d.error(err))) running += 1;
    }
  }

  async replanAll(reason) {
    const devices = this.getDevices().filter((d) => typeof d.replan === 'function');
    devices.forEach((d) => {
      d.lastPlanTm = null;
      d.lastPlanKey = null;
      d.groupPlans = null;
    });
    for (const d of devices) await d.replan(reason).catch((err) => d.error(err));
  }

  fastGrid(grid) {
    return !!grid && grid.gridIntervalMs > 0 && grid.gridIntervalMs <= BatteryControl.RISE_HOLD_MS;
  }

  async controlTick(devices, gridW) {
    const now = Date.now();
    await this.calibrationTick(devices, now);
    const preps = new Map();
    for (const d of devices) {
      if (typeof d.controlPrepare === 'function') {
        const prep = await d.controlPrepare(now).catch((err) => d.error(err));
        if (prep) preps.set(d, prep);
      }
    }
    const active = [...preps.keys()];
    if (!active.length) return;
    const isXom = (d) => ['xom', 'hold'].includes(preps.get(d).block) && !preps.get(d).refill;
    // eslint-disable-next-line global-require
    const grid = require('../../lib/helpers/GridConnection').gridDevice(this.homey);
    const stale = !!grid && typeof grid.isGridPowerStale === 'function' && grid.isGridPowerStale(now);
    const exportCapW = stale ? null : this.exportCapW();
    const capped = exportCapW === null ? [] : active.filter((d) => preps.get(d).block === 'discharge' && !preps.get(d).refill);
    const view = (d, capW) => ({
      getData: () => d.getData(),
      getName: () => d.getName(),
      getSettings: () => d.getSettings(),
      batterySettings: () => d.batterySettings(),
      getCapabilityValue: (cap) => d.getCapabilityValue(cap),
      soc: preps.get(d).calibrate === 'empty' ? Math.max(1, d.soc) : d.soc,
      reservePct: () => d.reservePct(),
      xomTargetPower: d.integratorW(),
      use: d.use,
      pricesNextHours: d.pricesNextHours,
      capW,
    });
    // eslint-disable-next-line global-require
    const XomSplit = require('../../lib/strategies/XomSplit');
    const splitFor = (views, cumulativePower, x) => (views.length ? XomSplit.split({
      devices: views, cumulativePower, x, minLoad: BUILTIN_MIN_LOAD_W, strategy: this.splitStrategy(active),
    }) : []);
    const planCapOf = (d) => (typeof d.planDischargeW === 'number' ? { dir: -1, w: d.planDischargeW } : null);
    if (!this.falls) this.falls = {};
    const leadW = (list) => list.reduce((a, d) => a + d.controlCommandW() - (Number(d.getCapabilityValue('measure_watt_avg')) || 0), 0);
    const settledGridW = (key, list, w, x) => x + BatteryControl.pendingErrW(this.falls[key], {
      errW: w - x, leadW: leadW(list), gridMs: (grid && grid.gridIntervalMs) || 0, now,
    });
    const commandW = (list) => list.reduce((a, d) => a + d.controlCommandW(), 0);
    const actualW = (d) => Number(d.getCapabilityValue('measure_watt_avg')) || 0;
    const candidates = active.filter(isXom);
    const emptying = capped.filter((d) => preps.get(d).calibrate === 'empty');
    const groups = { emptying, capped: capped.filter((d) => !emptying.includes(d)), xom: candidates };
    const isEmpty = (d) => emptying.includes(d) && d.soc <= 0;
    const without = (list) => gridW - active.filter((d) => !list.includes(d))
      .reduce((a, d) => a + (isEmpty(d) ? actualW(d) : d.controlCommandW()), 0);
    const xomW = this.xomAimW(candidates, without(candidates), (d) => d.integratorW());
    const aimW = { emptying: -exportCapW, capped: -exportCapW, xom: xomW };
    const settles = { emptying: true, capped: true, xom: (exportCapW !== null && xomW <= -exportCapW) || this.fastGrid(grid) };
    const needW = without([]) - (candidates.length || exportCapW === null ? xomW : -exportCapW);
    const steps = new Map();
    const stepFor = (d, split, settle) => {
      const step = BatteryControl.xomStep({
        prevW: d.xomTargetW, targetW: split.target, riseSince: d.xomRiseSince, now, settle,
      });
      return {
        riseSince: step.riseSince, targetW: Math.max(-split.maxDischarge, Math.min(split.maxCharge, step.w)), needW: split.target,
      };
    };
    const deliversW = (d) => {
      if (isEmpty(d)) return Math.max(0, -actualW(d));
      const step = steps.get(d);
      if (!step) return 0;
      const minW = Number(d.batterySettings().minDischargeW) || 0;
      const avgW = BatteryControl.average(d.xomAvgW, step.needW, now - (d.xomAvgTm || now));
      const on = (d.controlState && d.controlState.dischargeOn) || -avgW >= minW;
      return on && -step.targetW >= minW ? Math.max(0, -step.targetW) : 0;
    };
    const takesW = (d) => {
      const step = steps.get(d);
      return Math.max(0, step ? step.needW : d.controlCommandW());
    };
    const sumW = (list, f) => list.reduce((a, d) => a + f(d), 0);
    const fixed = active.filter((d) => !capped.includes(d) && !candidates.includes(d));
    const order = needW > 0 ? ['emptying', 'capped', 'xom'] : ['xom', 'capped', 'emptying'];
    const done = [];
    order.forEach((key) => {
      const list = groups[key];
      if (!list.length) return;
      const ownGridW = without(list);
      const deficitW = ownGridW - aimW[key] - sumW(list, (d) => d.integratorW());
      const othersTakeW = sumW(key === 'xom' ? done : [...done, ...fixed], takesW);
      const restW = deficitW > 0
        ? ownGridW - Math.min(deficitW, sumW(done, deliversW))
        : ownGridW + Math.min(-deficitW, othersTakeW);
      const groupGridW = settles[key] ? settledGridW(key, list, restW, aimW[key]) : restW;
      let members = list;
      let capOf = planCapOf;
      if (key === 'xom') {
        const charging = commandW(list) - (groupGridW - xomW) > 0;
        members = list.filter((d) => (charging ? !preps.get(d).noCharge : preps.get(d).block === 'xom'));
        capOf = (d) => {
          const follow = d.followCapW || null;
          const planW = charging ? Infinity : BatteryControl.homeCap(preps.get(d).homeCapW, Number(d.batterySettings().minDischargeW) || 0);
          if (planW === Infinity || (follow && follow.dir === -1 && follow.w <= planW)) return follow;
          return { dir: -1, w: planW };
        };
      }
      const splits = splitFor(members.map((d) => view(d, capOf(d))), groupGridW, aimW[key]);
      members.forEach((d) => {
        const split = splits.find((info) => info.id === d.getData().id);
        if (split) steps.set(d, stepFor(d, split, settles[key]));
      });
      done.push(...list);
    });
    const weight = (d) => Math.max(1, Number(d.getSettings().chargePower) || 0);
    const total = active.reduce((a, d) => a + weight(d), 0);
    const trust = !grid || typeof grid.trustsLearnedPhases !== 'function' || grid.trustsLearnedPhases(now);
    const specs = new Map(active.map((d) => [d, typeof d.fusePhases === 'function' ? d.fusePhases(trust) : {}]));
    const phaseShare = (d) => weight(d) / active
      .filter((e) => FuseGuard.phasesOverlap(specs.get(d), specs.get(e))).reduce((a, e) => a + weight(e), 0);
    const before = new Map(active.map((d) => [d, {
      actW: Number(d.getCapabilityValue('measure_watt_avg')), idleMs: d.lastActiveTm ? now - d.lastActiveTm : null,
    }]));
    const beforeW = Object.fromEntries(Object.entries(groups).map(([key, list]) => [key, commandW(list)]));
    await Promise.all(active.map((d) => {
      const step = steps.get(d);
      d.xomTargetW = step ? step.targetW : null;
      d.xomRiseSince = step ? step.riseSince : null;
      const xom = { targetW: step ? step.targetW : 0, needW: step ? step.needW : 0 };
      return d.controlApply(preps.get(d), now, gridW, xom, weight(d) / total, phaseShare(d), capped.includes(d)).catch((err) => d.error(err));
    }));
    Object.entries(groups).forEach(([key, list]) => {
      this.falls[key] = BatteryControl.trackFall(this.falls[key], { beforeW: beforeW[key], afterW: commandW(list), now });
    });
    this.trackGridResponse(active, before, gridW, now);
  }

  trackGridResponse(active, before, gridW, now) {
    if (!Number.isFinite(gridW)) return;
    // eslint-disable-next-line global-require
    const BatteryResponse = require('../../lib/strategies/BatteryResponse');
    if (!this.gridResponse) this.gridResponse = BatteryResponse.createState();
    const stepping = active.filter((d) => d.lastSetpointTm === now && typeof d.lastSetpointW === 'number');
    const stepW = stepping.reduce((a, d) => a + (d.lastSetpointW - (Number(before.get(d).actW) || 0)), 0);
    if (Math.abs(stepW) >= 200) {
      const { step } = this.gridResponse;
      const sameWay = step && Math.sign(stepW) === Math.sign(step.toW - step.fromW);
      const idle = stepping.map((d) => before.get(d)).filter((b) => Math.abs(b.actW || 0) < 50);
      this.gridResponse = BatteryResponse.onWrite(this.gridResponse, {
        now,
        setW: (sameWay ? step.toW : gridW) + stepW,
        actW: gridW,
        standstill: idle.length === stepping.length,
        idleMs: idle.length === stepping.length ? Math.min(...idle.map((b) => b.idleMs ?? 0)) : null,
      });
      return;
    }
    const { state, sample } = BatteryResponse.onReport(this.gridResponse, { now, actW: gridW });
    this.gridResponse = state;
    if (sample) {
      const idle = typeof sample.idleMs === 'number' ? ` (idle ${Math.round(sample.idleMs / 60000)} min)` : '';
      this.log(`[Bat Resp] grid meter: ${sample.kind}${idle} step ${Math.round(sample.toW - sample.fromW)} W in ${(sample.ms / 1000).toFixed(1)} s; `
        + `${BatteryResponse.describe(state)}`);
    }
  }

  checkDeviceCompatibility(homeyDevice) {
    if (this.autoSourceCapGroup(homeyDevice)) return { found: true, useMeasureSource: false };

    if (!(homeyDevice.driverId || '').includes('com.gruijter.powerhour')
      && SourceCaps.hasKind(homeyDevice, 'pct') && SourceCaps.hasKind(homeyDevice, 'w')) {
      return { found: true, useMeasureSource: false, needsMapping: true };
    }
    return { found: false };
  }

  autoSourceCapGroup(sourceDevice) {
    const caps = sourceDevice.capabilities || [];
    const hasCapability = (capability) => caps.includes(capability);
    if ((sourceDevice.class === 'battery' || sourceDevice.virtualClass === 'battery')
      && hasCapability('measure_battery') && hasCapability('measure_power')) {
      const energyData = sourceDevice.energyObj || sourceDevice.energy;
      const imported = energyData && energyData.meterPowerImportedCapability;
      const exported = energyData && energyData.meterPowerExportedCapability;
      return {
        group: {
          soc: 'measure_battery',
          newMeasurePower: 'measure_power',
          chargingState: hasCapability('battery_charging_state') ? 'battery_charging_state' : null,
          meterCharging: imported && hasCapability(imported) ? imported : null,
          meterDischarging: exported && hasCapability(exported) ? exported : null,
          setpoint: BatteryDriver.autoSetpoint(sourceDevice),
        },
        invert: false,
      };
    }
    const matched = SourceCaps.matchGroup(caps, this.ds.sourceCapGroups, ['invertPower']);
    if (!matched) return null;
    const group = { ...matched, setpoint: BatteryDriver.autoSetpoint(sourceDevice) };
    delete group.invertPower;
    return { group, invert: !!matched.invertPower };
  }

  static autoSetpoint(sourceDevice) {
    const obj = sourceDevice.capabilitiesObj && sourceDevice.capabilitiesObj.target_power;
    if (obj) return obj.setable === true ? 'target_power' : null;
    return (sourceDevice.capabilities || []).includes('target_power') ? 'target_power' : null;
  }

  static CAP_ROLES = ['soc', 'power', 'chargePower', 'dischargePower', 'meterCharging', 'meterDischarging', 'setpoint'];

  static ROLE_KINDS = {
    soc: 'pct', power: 'w', chargePower: 'w', dischargePower: 'w', meterCharging: 'kwh', meterDischarging: 'kwh', setpoint: 'setW',
  };

  static roleView(group) {
    const view = {};
    BatteryDriver.CAP_ROLES.forEach((role) => {
      view[role] = group[role] || null;
    });
    if (group.newMeasurePower) view.power = group.newMeasurePower;
    return view;
  }

  sourceCapGroupFor(sourceDevice, stored) {
    const auto = this.autoSourceCapGroup(sourceDevice) || { group: {}, invert: false };
    const chosen = SourceCaps.chosenFor(stored, sourceDevice.id);
    const detected = BatteryDriver.detectedFor(stored, sourceDevice.id);
    const picked = SourceCaps.applyChoice(sourceDevice, BatteryDriver.roleView(auto.group), BatteryDriver.CAP_ROLES, chosen);
    const group = { ...auto.group, ...picked };
    let { invert } = auto;
    const sign = BatteryDriver.SIGNS.includes(chosen.sign) ? chosen.sign : BatteryDriver.usableSign(auto.group, detected);
    const setpointSign = BatteryDriver.SIGNS.includes(chosen.setpointSign) ? chosen.setpointSign : detected.setpointSign;
    if (auto.group.newMeasurePower) {
      group.newMeasurePower = picked.power;
      delete group.power;
    }
    if (sign === 'normal') invert = false;
    if (sign === 'inverted') {
      invert = true;
      if (group.newMeasurePower) {
        group.power = group.newMeasurePower;
        delete group.newMeasurePower;
        delete group.chargingState;
      }
    }
    Object.keys(group).forEach((key) => {
      if (!group[key]) delete group[key];
    });
    const hasPower = group.power || group.newMeasurePower || group.chargePower || group.dischargePower;
    const setpointInvert = setpointSign === 'inverted';
    return group.soc && hasPower ? { group, invert, setpointInvert } : null;
  }

  static SIGNS = ['normal', 'inverted'];

  static usableSign(autoGroup, detected) {
    return autoGroup.chargingState ? null : detected.sign;
  }

  static detectedFor(stored, sourceId) {
    return (stored && stored.sourceId === sourceId && stored.detected) || {};
  }

  async historyOf(source, group) {
    if (!this.homey.app.api) return null;
    const caps = { soc: group.soc, power: group.newMeasurePower || group.power, setpoint: group.setpoint };
    const key = JSON.stringify([source.id, caps]);
    const now = Date.now();
    if (!this.historyCache || this.historyCache.key !== key || now - this.historyCache.tm > HISTORY_CACHE_MS) {
      this.historyCache = { key, tm: now, hist: BatteryHistory.fetchHistory(this.homey.app.api, source.id, caps).catch(() => null) };
    }
    let timer;
    const timeout = new Promise((resolve) => {
      timer = this.homey.setTimeout(() => resolve(null), PROPOSAL_WAIT_MS);
    });
    return Promise.race([this.historyCache.hist, timeout]).finally(() => this.homey.clearTimeout(timer));
  }

  async detectSigns(source, stored) {
    const resolved = this.sourceCapGroupFor(source, { ...(stored || {}), detected: null });
    const found = resolved ? BatteryHistory.signs(await this.historyOf(source, resolved.group)) : {};
    const before = BatteryDriver.detectedFor(stored, source.id);
    const detected = { sign: found.sign || before.sign || null, setpointSign: found.setpointSign || before.setpointSign || null };
    if (!this.detectedSigns) this.detectedSigns = new Map();
    this.detectedSigns.set(source.id, detected);
    if (found.sign || found.setpointSign) this.log('signs from history:', source.name, found);
    return detected;
  }

  setupStore(deviceId, caps) {
    const detected = (this.detectedSigns && this.detectedSigns.get(deviceId)) || null;
    return { key: 'sourceCaps', value: detected ? { sourceId: deviceId, caps, detected } : { sourceId: deviceId, caps } };
  }

  static mixedPower(group) {
    return !!((group.power || group.newMeasurePower) && (group.chargePower || group.dischargePower));
  }

  async _setupSourceDevice(settings) {
    return PairSetup.apiDevice(this, settings.homey_device_id);
  }

  repairActions() {
    return [{
      id: 'learnReset', step: 'battery', label: this.homey.__('battery_learned.reset'), info: this.homey.__('battery_learned.reset_hint'),
    }];
  }

  async setupRoles(dev, stored) {
    const source = await this._setupSourceDevice(dev.settings);
    if (!source) return null;
    const auto = this.autoSourceCapGroup(source) || { group: {}, invert: false };
    const chosen = SourceCaps.chosenFor(stored, source.id);
    const detected = await this.detectSigns(source, stored);
    const roles = BatteryDriver.CAP_ROLES.map((key) => ({
      key, kind: BatteryDriver.ROLE_KINDS[key], label: this.homey.__(`repair.setup_role_${key}`),
    }));
    const signLabel = (inverted) => this.homey.__(inverted ? 'repair.setup_sign_inverted' : 'repair.setup_sign_normal');
    const view = BatteryDriver.roleView(auto.group);
    const items = SourceCaps.roleItems(source, roles, view, chosen)
      .map((item) => (['chargePower', 'dischargePower'].includes(item.key) ? { ...item, alt: 'power' } : item));
    items.push({
      needs: 'power',
      key: 'sign',
      label: this.homey.__('repair.setup_role_sign'),
      auto: signLabel(BatteryDriver.usableSign(auto.group, detected) ? detected.sign === 'inverted' : auto.invert),
      options: [{ id: 'normal', label: signLabel(false) }, { id: 'inverted', label: signLabel(true) }],
      selected: chosen.sign || 'auto',
      noNone: true,
    });
    items.push({
      needs: 'setpoint',
      key: 'setpointSign',
      label: this.homey.__('repair.setup_role_setpointSign'),
      auto: signLabel(detected.setpointSign === 'inverted'),
      options: [{ id: 'normal', label: signLabel(false) }, { id: 'inverted', label: signLabel(true) }],
      selected: chosen.setpointSign || 'auto',
      noNone: true,
    });
    items.filter((item) => ['soc', 'power'].includes(item.key) && !item.auto && item.selected === 'auto' && item.options.length === 1)
      .forEach((item) => {
        item.selected = item.options[0].id;
      });
    const at = (key) => items.findIndex((item) => item.key === key);
    items.splice(at('power') + 1, 0, ...items.splice(at('sign'), 1));
    items.splice(at('setpoint') + 1, 0, ...items.splice(at('setpointSign'), 1));
    const STEP_OF = {
      meterCharging: 'device_meters', meterDischarging: 'device_meters', setpoint: 'control', setpointSign: 'control',
    };
    items.forEach((item) => {
      if (STEP_OF[item.key]) item.step = STEP_OF[item.key];
      if (item.key === 'setpointSign' || (item.key === 'setpoint' && item.auto && item.selected !== 'none')) item.setting = 'batteryControl';
    });
    const setpoint = items[at('setpoint')];
    const controllable = !!setpoint.auto || setpoint.options.length > 0;
    return {
      deviceId: source.id,
      title: this.homey.__('repair.setup_caps_title'),
      text: `${source.name}. ${this.homey.__('repair.setup_caps_text')}`,
      detected: !!auto.group.newMeasurePower,
      items: controllable ? items : items.filter((item) => STEP_OF[item.key] !== 'control'),
      stepTexts: controllable ? {} : { control: this.homey.__('repair.setup_no_control') },
      pairHidden: !!(view.soc && (view.power || (view.chargePower && view.dischargePower)) && view.setpoint),
    };
  }

  async setupInfo(setting, def, dev) {
    if (setting.id !== 'batteryControl') return null;
    const source = await this._setupSourceDevice(dev.settings);
    if (!source || (source.capabilities || []).includes('target_power_mode')) return null;
    return `${setting.info || ''} ${this.homey.__('repair.setup_bat_external')}`.trim();
  }

  hasPeakTariff() {
    // eslint-disable-next-line global-require
    const grid = require('../../lib/helpers/GridConnection').gridDevice(this.homey);
    // eslint-disable-next-line global-require
    return !!(grid && grid.peakConfig && require('../../lib/strategies/PeakTariff').isActive(grid.peakConfig));
  }

  setupValue(id, value, dev, current) {
    if (id === 'selfUseGrid' && current.device) return current.settings.selfUseGrid === true;
    if (current.device || !this.hasPeakTariff()) return value;
    if (id === 'peakShaving') return true;
    return id === 'peakReservePct' ? PEAK_RESERVE_PCT : value;
  }

  async setupProposals(dev) {
    const source = await this._setupSourceDevice(dev.settings);
    const auto = source && this.autoSourceCapGroup(source);
    if (!auto) return {};
    const hist = await this.historyOf(source, auto.group);
    const { sign } = BatteryHistory.signs(hist);
    const proposal = BatteryHistory.proposalOf(hist, sign ? sign === 'inverted' : auto.invert);
    this.log('setup proposal from history:', source.name, proposal);
    return proposal;
  }

  defaultMinProfit(group) {
    const prices = ((this.pricesNextHours && this.pricesNextHours[group]) || []).filter((p) => Number.isFinite(p));
    const mean = prices.length ? prices.reduce((a, p) => a + p, 0) / prices.length : 0;
    return mean > 0 ? Number((MIN_PROFIT_SHARE * mean).toPrecision(2)) : null;
  }

  setupParsed(settings, repairing) {
    if (repairing) return;
    const minProfit = this.defaultMinProfit(Number(settings.tariff_update_group));
    settings.minProfit = minProfit === null ? 0 : minProfit;
  }

  setupNewStore(settings) {
    return this.defaultMinProfit(Number(settings.tariff_update_group)) === null ? { minProfitAuto: true } : {};
  }

  refreshSettingsViews(except) {
    this.getDevices().filter((d) => d !== except && !d.isDeleted)
      .forEach((d) => {
        SettingsView.update(d).catch((err) => d.error(err));
      });
  }

  byId(devices) {
    return [...devices].sort((a, b) => (a.getData().id < b.getData().id ? -1 : 1));
  }

  splitStrategy(devices) {
    const d = this.byId((devices || []).filter((x) => typeof x.batterySplit === 'function'))[0];
    return d ? d.batterySplit() : 'efficient';
  }

  setupSettings(dev) {
    let evChargers = 0;
    try {
      evChargers = this.homey.drivers.getDriver('evCharger').getDevices().length;
    } catch {
    }
    const otherBattery = this.getDevices().some((d) => !d.isDeleted && d.getSettings().homey_device_id !== dev.settings.homey_device_id);
    return this.ds.setup.settings.filter((id) => (id !== 'dischargeToEv' || evChargers) && (!['groupPlan', 'batterySplit'].includes(id) || otherBattery));
  }

  setupCalc(values) {
    const wear = values.wearCalc ? BatteryDriver.wearCost(values) : 0;
    return wear > 0 ? { wearCost: wear } : {};
  }

  static wearCost({ wearPurchasePrice, batCapacity, wearCycles }) {
    const throughput = Number(batCapacity) * Number(wearCycles) * ((1 + WEAR_END_OF_LIFE) / 2);
    const price = Number(wearPurchasePrice);
    if (!(throughput > 0) || !(price > 0)) return 0;
    return Math.round((price / throughput) * 10000) / 10000;
  }

  async setupValidate(settings, caps) {
    if (['batCapacity', 'chargePower', 'dischargePower'].some((id) => !(Number(settings[id]) > 0))) {
      throw Error(this.homey.__('error_setup_bat_specs'));
    }
    if (['chargePower', 'dischargePower'].some((id) => Number(settings[id]) < MIN_SPEC_W)) {
      throw Error(this.homey.__('error_setup_bat_watt'));
    }
    await this.setupCheckCaps(settings, caps);
  }

  async setupCheckCaps(settings, caps) {
    const source = await this._setupSourceDevice(settings);
    if (!source) return;
    const resolved = this.sourceCapGroupFor(source, { sourceId: source.id, caps });
    if (!resolved) throw Error(this.homey.__('error_setup_bat_caps_missing'));
    if (BatteryDriver.mixedPower(resolved.group)) throw Error(this.homey.__('error_setup_bat_power_mixed'));
  }

  capabilitiesFor(settings = {}) {
    const caps = super.capabilitiesFor(settings);
    if (!caps.includes('roi_duration')) caps.push('roi_duration');
    caps.push('battery_mode', 'battery_action');
    ['day', 'month', 'year'].forEach((p) => caps.push(`meter_kwh_last_${p}.charged`, `meter_kwh_this_${p}.charged`,
      `meter_kwh_last_${p}.discharged`, `meter_kwh_this_${p}.discharged`));
    caps.push('meter_kwh_this_hour.charged', 'meter_kwh_this_hour.discharged');
    return caps;
  }
}

module.exports = BatteryDriver;
