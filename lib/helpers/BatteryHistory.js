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

const InsightsHistory = require('./InsightsHistory');

const MIN_RUN_PCT = 30;
const SOC_NOISE_PCT = 0.5;
const POWER_ROUND_W = 100;
const HOUR_MS = 60 * 60 * 1000;
const SIGN_MIN_DSOC = 1;
const SIGN_MIN_W = 100;
const SIGN_MIN_VOTES = 4;
const SIGN_SHARE = 0.8;

const propose = (soc, power) => {
  const pw = new Map(power.map((e) => [e.t, e.v]));
  const pts = soc.filter((e) => pw.has(e.t)).sort((a, b) => a.t - b.t).map((e) => ({ soc: e.v, w: pw.get(e.t) }));
  const out = {};
  if (pts.length < 3) return out;
  const socs = pts.map((p) => p.soc);
  const ws = pts.map((p) => p.w);
  if (Math.max(...socs) - Math.min(...socs) < MIN_RUN_PCT || !(Math.max(...ws) > 0 && Math.min(...ws) < 0)) return out;

  const runs = [];
  let i = 0;
  while (i < pts.length - 1) {
    let j = i;
    while (j + 1 < pts.length && pts[j + 1].soc - pts[j].soc <= SOC_NOISE_PCT) j += 1;
    const drop = pts[i].soc - pts[j].soc;
    if (drop >= MIN_RUN_PCT) {
      let kwh = 0;
      for (let k = i; k < j; k += 1) kwh -= (pts[k].w + pts[k + 1].w) / 2000;
      if (kwh > 0) runs.push((kwh / drop) * 100);
    }
    i = Math.max(j, i + 1);
  }
  if (runs.length) out.batCapacity = Math.round((runs.reduce((a, v) => a + v, 0) / runs.length) * 10) / 10;

  const limit = (values) => {
    const max = Math.max(...values);
    return max > 0 ? Math.ceil(max / POWER_ROUND_W) * POWER_ROUND_W : null;
  };
  const charge = limit(ws);
  const discharge = limit(ws.map((w) => -w));
  if (charge) out.chargePower = charge;
  if (discharge) out.dischargePower = discharge;
  return out;
};

const signOf = (soc, values) => {
  const vals = new Map(values.map((e) => [e.t, e.v]));
  const pts = soc.filter((e) => vals.has(e.t)).sort((a, b) => a.t - b.t);
  let agree = 0;
  let oppose = 0;
  const wSigns = new Set();
  const socSigns = new Set();
  for (let k = 0; k < pts.length - 1; k += 1) {
    const a = pts[k];
    const b = pts[k + 1];
    const dSoc = b.v - a.v;
    const w = (vals.get(a.t) + vals.get(b.t)) / 2;
    if (Math.abs(b.t - a.t - HOUR_MS) < HOUR_MS / 10 && Math.abs(dSoc) >= SIGN_MIN_DSOC && Math.abs(w) >= SIGN_MIN_W) {
      if (Math.sign(dSoc) === Math.sign(w)) agree += 1;
      else oppose += 1;
      wSigns.add(Math.sign(w));
      socSigns.add(Math.sign(dSoc));
    }
  }
  const votes = agree + oppose;
  if (votes < SIGN_MIN_VOTES || (wSigns.size === 1 && socSigns.size === 2)) return null;
  if (agree >= SIGN_SHARE * votes) return 'normal';
  if (oppose >= SIGN_SHARE * votes) return 'inverted';
  return null;
};

const logIdOf = (sourceId, cap) => InsightsHistory.deviceLogId(sourceId, cap === 'measure_power' ? 'energy_power' : cap);

const fetchHistory = async (api, sourceId, { soc, power, setpoint }) => {
  if (!api || !sourceId || !soc) return null;
  const hourly = async (cap) => (cap ? (await InsightsHistory.fetchHistory(api, logIdOf(sourceId, cap), ['last7Days']).catch(() => []))
    .filter((e) => !e.coarse && typeof e.v === 'number') : []);
  const socs = await hourly(soc);
  if (!socs.length) return null;
  return { socs, powers: await hourly(power), setpoints: await hourly(setpoint) };
};

const signs = (hist) => (hist ? {
  sign: hist.powers.length ? signOf(hist.socs, hist.powers) : null,
  setpointSign: hist.setpoints.length ? signOf(hist.socs, hist.setpoints) : null,
} : {});

const proposalOf = (hist, invert = false) => {
  if (!hist || !hist.powers.length) return {};
  return propose(hist.socs, hist.powers.map((e) => ({ t: e.t, v: invert ? -e.v : e.v })));
};

module.exports = {
  propose,
  signOf,
  signs,
  fetchHistory,
  proposalOf,
};
