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

const BatteryUse = require('./BatteryUse');

const HYSTERESIS_PCT = 10;
const EFF_MARGIN = 1.1;
const BALANCE_PCT = 20;
const STRATEGIES = ['efficient', 'balanced', 'equal'];

const efficientSpeed = (speeds) => speeds
  .filter((s) => s.power > 0 && s.eff > 0)
  .reduce((best, s) => (s.eff > best.eff || (s.eff === best.eff && s.power > best.power) ? s : best), { power: 0, eff: 0 });

const speedsFromSettings = (settings) => {
  const speeds = (list) => list
    .map(([power, loss]) => ({ power: Number(settings[power]) || 0, eff: 1 - ((Number(settings[loss]) || 0) / 100) }))
    .filter((speed) => speed.power);
  return {
    chargeSpeeds: speeds([['chargePower', 'chargeLoss'], ['chargePowerEff', 'chargeLossEff'], ['chargePower3', 'chargeLoss3']]),
    dischargeSpeeds: speeds([['dischargePower', 'dischargeLoss'], ['dischargePowerEff', 'dischargeLossEff'], ['dischargePower3', 'dischargeLoss3']]),
  };
};

// Energy a battery can still take (charging) or give (discharging): weight for 'equal'. capKwh optional.
const energyWeight = (b, charging) => {
  const pct = charging ? 100 - b.socPct : b.socPct;
  return Math.max(0.1, b.capKwh > 0 ? (pct / 100) * b.capKwh : pct);
};

const splitEqual = (bats, totalW, charging) => {
  const share = bats.map(() => 0);
  let rest = totalW;
  for (let round = 0; round < bats.length && rest > 1e-6; round += 1) {
    const open = bats.map((b, i) => i).filter((i) => bats[i].maxW > 0 && share[i] < bats[i].maxW - 1e-6);
    const w = open.reduce((a, i) => a + energyWeight(bats[i], charging), 0);
    if (!(w > 0)) break;
    let added = 0;
    for (const i of open) {
      const add = Math.min(bats[i].maxW - share[i], (rest * energyWeight(bats[i], charging)) / w);
      share[i] += add;
      added += add;
    }
    rest -= added;
  }
  return share;
};

// strategy: 'efficient' (fewest batteries at their efficient power), 'balanced' (the same, but charge level first
// once levels are more than BALANCE_PCT apart) or 'equal' (all batteries, by the energy they can take or give).
const split = (bats, totalW, charging, hysteresisPct = HYSTERESIS_PCT, strategy = 'efficient') => {
  if (strategy === 'equal') return splitEqual(bats, totalW, charging);
  const effPct = (b) => Math.round(100 * b.speed.eff);
  const bonus = (b) => (b.active ? hysteresisPct : 0);
  const score = (b) => (charging ? b.socPct - bonus(b) : -(b.socPct + bonus(b)));
  const candidates = bats.map((b, i) => i).filter((i) => bats[i].maxW > 0);
  const socs = candidates.map((i) => bats[i].socPct);
  const spread = socs.length > 1 ? Math.max(...socs) - Math.min(...socs) : 0;
  // Balancing starts above BALANCE_PCT and, while the level leader works, goes on down to half of it (no flip-flop).
  const leader = candidates.reduce((best, i) => (best === null || (charging ? bats[i].socPct < bats[best].socPct
    : bats[i].socPct > bats[best].socPct) ? i : best), null);
  const levelFirst = strategy === 'balanced' && (spread > BALANCE_PCT || (spread > BALANCE_PCT / 2 && !!(leader !== null && bats[leader].active)));
  const order = candidates
    .sort((i, j) => (levelFirst ? score(bats[i]) - score(bats[j]) : 0)
      || ((bats[i].costClass || 0) - (bats[j].costClass || 0))
      || (BatteryUse.rank(bats[i].cycles) - BatteryUse.rank(bats[j].cycles))
      || (effPct(bats[j]) - effPct(bats[i])) || (score(bats[i]) - score(bats[j])));
  const effCap = (i) => Math.min(bats[i].speed.power || bats[i].maxW, bats[i].maxW);
  const busy = order.filter((i) => bats[i].active).length;
  let n = order.length;
  for (let k = 0; k < order.length; k += 1) {
    const margin = k + 1 < busy ? 1 / EFF_MARGIN : EFF_MARGIN;
    const fits = order.slice(0, k + 1).reduce((a, i) => a + Math.min(effCap(i) * margin, bats[i].maxW), 0);
    if (fits >= totalW - 1e-6) {
      n = k + 1;
      break;
    }
  }
  const used = order.slice(0, n);
  const weight = (i) => Math.max(0.1, charging ? 100 - bats[i].socPct : bats[i].socPct);
  const share = bats.map(() => 0);
  let rest = totalW;
  for (const limit of [effCap, (i) => bats[i].maxW]) {
    for (let round = 0; round < used.length && rest > 1e-6; round += 1) {
      const open = used.filter((i) => share[i] < limit(i) - 1e-6);
      const w = open.reduce((a, i) => a + weight(i), 0);
      if (!(w > 0)) break;
      let added = 0;
      for (const i of open) {
        const add = Math.min(limit(i) - share[i], (rest * weight(i)) / w);
        share[i] += add;
        added += add;
      }
      rest -= added;
    }
  }
  return share;
};

module.exports = {
  efficientSpeed, speedsFromSettings, split, HYSTERESIS_PCT, BALANCE_PCT, STRATEGIES,
};
