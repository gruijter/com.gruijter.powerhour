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

const BatterySplit = require('./BatterySplit');
const BatteryEfficiency = require('./BatteryEfficiency');
const BatteryUse = require('./BatteryUse');
const { boundMissKwh } = require('./BatteryCalibration');

const EPS_KWH = 0.001;

const zeroPowerBlock = ({ usableSurplusW = 0, usableDeficitW = 0 }, storedKwh, solarPays = true) => {
  if (usableSurplusW > 0) return { block: 'idle' };
  if (usableDeficitW > 0) return { block: storedKwh > EPS_KWH && solarPays ? 'hold' : 'idle' };
  return solarPays ? { block: 'hold', quiet: true } : { block: 'idle' };
};
const MAX_GAP_MIN = 30;
const BRIDGE_MAX_SHARE = 0.03;

const bridgeGaps = (strategies, { priceInterval = 60, limited = () => false } = {}) => {
  const maxGap = Math.floor(MAX_GAP_MIN / priceInterval);
  if (maxGap < 1) return strategies;
  strategies.forEach((st) => {
    const n = Object.keys(st).length;
    let i = 0;
    while (i < n) {
      const { block } = st[i] || {};
      if (block !== 'charge' && block !== 'discharge') {
        i += 1;
        continue;
      }
      let last = i;
      for (let j = i + 1; j < n && j - last <= maxGap + 1; j += 1) {
        if (st[j].block === block) last = j;
        else if (st[j].power !== 0 || limited(j)) break;
      }
      const run = [];
      for (let j = i; j <= last; j += 1) run.push(j);
      if (run.some((j) => st[j].block !== block)) {
        const dur = (j) => (st[j].block === block ? st[j].duration : priceInterval);
        const totalMin = run.reduce((a, j) => a + dur(j), 0);
        const wh = run.reduce((a, j) => a + st[j].power * dur(j), 0);
        const power = Math.round(wh / totalMin);
        const priceOf = (j) => (block === 'charge' ? st[j].price : st[j].exportPrice);
        const cost = (pw) => run.reduce((a, j) => a + ((pw(j) * dur(j)) / 60000) * priceOf(j), 0);
        const extra = cost(() => power) - cost((j) => (st[j].block === block ? st[j].power : 0));
        const base = run.reduce((a, j) => a + Math.abs((st[j].block === block ? st[j].power * dur(j) : 0) / 60000) * Math.abs(priceOf(j)), 0);
        if (extra <= BRIDGE_MAX_SHARE * base) {
          const socBefore = i > 0 ? st[i - 1].soc : st[i].soc;
          const socEnd = st[last].soc;
          let done = 0;
          run.forEach((j) => {
            done += dur(j);
            const { quiet, homeCapW, ...rest } = st[j];
            st[j] = {
              ...rest, power, duration: dur(j), block, soc: Math.round(socBefore + ((socEnd - socBefore) * done) / totalMin),
            };
          });
        }
      }
      i = last + 1;
    }
  });
  return strategies;
};

const MAX_SHIFT_MIN = 180;

const joinCharges = (strategies, {
  priceInterval = 60, startMinute = 0, netAt = () => ({}), minimizeGrid = false, running = [], bounded = [],
} = {}) => {
  const maxShift = Math.floor(MAX_SHIFT_MIN / priceInterval);
  const elapsed = startMinute % priceInterval;
  const minutes = (t) => (t === 0 ? priceInterval - elapsed : priceInterval);
  const surplusAt = (t) => (Number(netAt(t).usableSurplusW) || 0) > 0;
  const importW = (t, sumW) => (Number(netAt(t).deficitW) || 0) - (Number(netAt(t).surplusW) || 0) + sumW;
  const othersW = (st, t) => strategies.reduce((a, o) => a + (o !== st && o[t] ? o[t].power : 0), 0);

  const fits = (st, t, power) => {
    if (strategies.some((o) => o !== st && o[t] && o[t].power < 0)) return false;
    const { limitW } = netAt(t);
    if (!Number.isFinite(limitW)) return true;
    const others = othersW(st, t);
    return importW(t, others + power) <= Math.max(limitW, importW(t, others + st[t].power));
  };

  const shifted = (st, from, to, lo, hi, late) => {
    const socStep = (t) => st[t].soc - (t > 0 ? st[t - 1].soc : st[0].soc);
    const run = [];
    const rest = [];
    for (let t = lo; t <= hi; t += 1) (t >= from && t <= to ? run : rest).push({ power: st[t].power, step: socStep(t) });
    let moved = run;
    if (lo === 0 && elapsed > 0) {
      const share = elapsed / priceInterval;
      moved = [...run, { power: 0, step: 0 }].map((p, i) => {
        const prev = i > 0 ? run[i - 1] : null;
        return {
          power: i === 0 ? p.power : Math.round((prev.power * share) + (p.power * (1 - share))),
          step: (prev ? prev.step * share : 0) + (p.step * (1 - share)),
        };
      });
      rest.pop();
    }
    const list = late ? [...rest, ...moved] : [...moved, ...rest];
    let soc = lo > 0 ? st[lo - 1].soc : st[0].soc;
    return list.map((p, i) => {
      const t = lo + i;
      soc = Math.min(100, Math.max(0, soc + p.step));
      const {
        price, exportPrice, noCharge, minSolarW,
      } = st[t];
      const zero = p.power > 0 ? { block: 'charge' } : zeroPowerBlock(netAt(t), soc, minimizeGrid || !noCharge);
      return {
        power: p.power,
        duration: p.power > 0 ? minutes(t) : 0,
        soc: Math.round(soc),
        price,
        exportPrice,
        ...zero,
        ...(noCharge ? { noCharge } : {}),
        ...(minSolarW ? { minSolarW } : {}),
      };
    });
  };

  const runsOf = (st, n) => {
    const runs = [];
    for (let t = 0; t < n; t += 1) {
      if (st[t].block === 'charge' && st[t].power > 0) {
        const last = runs[runs.length - 1];
        if (last && last[1] === t - 1) last[1] = t;
        else runs.push([t, t]);
      }
    }
    return runs;
  };

  const joinOne = (st, n, now) => {
    const runs = runsOf(st, n);
    if (now && runs.length && runs[0][0] > 0) runs.unshift([-1, -1]);
    for (let k = 0; k + 1 < runs.length; k += 1) {
      const [a, b] = runs[k];
      const [c, d] = runs[k + 1];
      const gap = c - b - 1;
      let free = gap <= maxShift;
      for (let t = Math.max(0, a); free && t <= d; t += 1) free = !surplusAt(t) && (t <= b || t >= c || st[t].power === 0);
      if (free) {
        const options = [{
          from: c, to: d, lo: b + 1, hi: d,
        }];
        if (a > 0) {
          options.push({
            from: a, to: b, lo: a, hi: c - 1, late: true,
          });
        }
        const costOf = (slots, lo) => slots.reduce((acc, s, i) => acc + ((s.power * minutes(lo + i)) / 60000) * s.price, 0);
        const best = options.map((o) => {
          const old = [];
          for (let t = o.lo; t <= o.hi; t += 1) old.push(st[t]);
          const slots = shifted(st, o.from, o.to, o.lo, o.hi, o.late);
          const base = costOf(old, o.lo);
          return {
            ...o, slots, extra: costOf(slots, o.lo) - base, base,
          };
        }).filter((o) => o.extra <= (BRIDGE_MAX_SHARE * Math.abs(o.base)) + 1e-9 && o.slots.every((s, i) => !s.power || fits(st, o.lo + i, s.power)))
          .reduce((x, y) => (x && x.extra <= y.extra + 1e-9 ? x : y), null);
        if (best) {
          best.slots.forEach((s, i) => {
            st[best.lo + i] = s;
          });
          return true;
        }
      }
    }
    return false;
  };

  strategies.forEach((st, i) => {
    if (bounded[i]) return;
    const n = Object.keys(st).length;
    let joined = true;
    while (joined) joined = joinOne(st, n, running[i] > 0);
  });
  return strategies;
};

const LEVEL_KWH = 0.025;
const PART_SHARE = 0.03;
const RUN_STEP_W = 100;
const MIN_LEVELS = 100;
const MAX_LEVELS = 400;
const REFUND_PASSES = 4;

const effCurve = (speeds) => {
  const list = speeds.filter((s) => s.power > 0 && s.eff > 0).sort((a, b) => a.power - b.power);
  return (powerW) => {
    let best = 0;
    list.forEach((s, k) => {
      if (s.power >= powerW) best = Math.max(best, s.eff);
      const next = list[k + 1];
      if (next && powerW > s.power && powerW < next.power) {
        const f = (powerW - s.power) / (next.power - s.power);
        best = Math.max(best, (((1 - f) * s.power * s.eff) + (f * next.power * next.eff)) / powerW);
      }
    });
    return best;
  };
};

const steadyEffCurve = (speeds, dir) => {
  const curve = effCurve(speeds);
  const list = speeds.filter((s) => s.power > 0 && s.eff > 0);
  const lowW = Math.min(...list.map((s) => s.power));
  const fit = BatteryEfficiency.fitSpeeds(list, dir);
  return (powerW) => (powerW >= lowW || !fit ? curve(powerW) : Math.min(curve(powerW), BatteryEfficiency.effAt(fit, powerW, dir)));
};

const steadyOf = (b) => ({
  charge: { eff: steadyEffCurve(b.chargeSpeeds, 'charge'), maxW: Math.max(0, ...b.chargeSpeeds.map((sp) => sp.power)) },
  discharge: { eff: steadyEffCurve(b.dischargeSpeeds, 'discharge'), maxW: Math.max(0, ...b.dischargeSpeeds.map((sp) => sp.power)) },
});

const MIN_FOLLOW_EFF = 0.05;
const MIN_FOLLOW_GAP = 0.01;
const followEff = (curve, needW) => (needW > 0 ? Math.max(MIN_FOLLOW_EFF, curve.eff(Math.min(needW, curve.maxW))) : null);

const gridPays = ({
  prices, exportPrices, buy, sell, overLimit, allowGridCharge, allowExport, chargeEff, dischargeEff, fc, terminal,
}) => {
  const n = prices.length;
  const gridCharge = new Array(n).fill(false);
  const exportTo = new Array(n).fill(false);
  if (allowGridCharge) {
    let bestSell = -Infinity;
    let peakLater = false;
    for (let t = n - 1; t >= 0; t -= 1) {
      const cost = prices[t] / chargeEff;
      gridCharge[t] = peakLater || terminal - cost >= fc || (bestSell * dischargeEff) - cost >= fc;
      if (sell[t] !== null) bestSell = Math.max(bestSell, sell[t]);
      if (overLimit[t]) peakLater = true;
    }
  }
  if (allowExport) {
    let minBuy = Infinity;
    for (let t = 0; t < n; t += 1) {
      exportTo[t] = (exportPrices[t] - fc) * dischargeEff >= terminal || (exportPrices[t] * dischargeEff) - (minBuy / chargeEff) >= fc;
      if (buy[t] !== null) minBuy = Math.min(minBuy, buy[t]);
    }
  }
  return { gridCharge, exportTo };
};

const dcOf = (acKwh, eff, charging, idleKwh, restKwh) => (charging
  ? Math.min((acKwh * eff) - restKwh, acKwh - idleKwh)
  : Math.max((acKwh / eff) + restKwh, acKwh + idleKwh));

const restShare = (w, runW) => (runW > 0 ? Math.max(0, 1 - (w / runW)) : 0);

const acFor = (dcKwh, hours, maxW, eff, charging, idleKwh = 0, runW = 0) => {
  const dcAt = (w) => {
    const e = eff(w);
    if (!(e > 0)) return 0;
    return dcOf((w * hours) / 1000, e, charging, idleKwh, idleKwh * restShare(w, runW));
  };
  if (dcKwh <= 0) return 0;
  if (dcAt(maxW) < dcKwh - 1e-9) return null;
  let lo = 0;
  let hi = maxW;
  for (let i = 0; i < 30; i += 1) {
    const mid = (lo + hi) / 2;
    if (dcAt(mid) < dcKwh) lo = mid;
    else hi = mid;
  }
  return (hi * hours) / 1000;
};

const gridKwhPenalty = (prices, exportPrices) => 10 * Math.max(0.1, ...prices.map(Math.abs), ...(exportPrices || []).map(Math.abs));

const solarFirstPrices = (prices, cycleCost) => {
  const lost = -(Math.max(0, ...prices.map(Math.abs)) + cycleCost);
  return prices.map(() => lost);
};

const solarFields = (minW) => {
  if (minW === Infinity) return { noCharge: true };
  return minW > 0 ? { minSolarW: minW } : {};
};

const cycleCostFor = ({ minPriceDelta = 0, wearCost = 0, minimizeGrid = false }) => (minimizeGrid ? 0 : minPriceDelta) + wearCost;

const overLimitNet = (n) => Number.isFinite(n.limitW) && n.limitW !== null && (Number(n.deficitW) || 0) > n.limitW;

const SOLAR_STEP_W = 10;
const solarMinW = ({
  prices, exportPrices, solarExportPrices = null, netAt = () => ({}), cycleCost, chargeEffAt, maxChargeW, dischargeEff, allowExport = true, leftPrice = null,
}) => {
  const exp = (t) => (exportPrices && exportPrices[t] !== undefined ? exportPrices[t] : prices[t]);
  const solarExp = (t) => (solarExportPrices && solarExportPrices[t] !== undefined ? solarExportPrices[t] : exp(t));
  const effs = [];
  for (let w = SOLAR_STEP_W; w <= Math.max(SOLAR_STEP_W, maxChargeW); w += SOLAR_STEP_W) effs.push([w, chargeEffAt(w)]);
  let bestSell = leftPrice ?? prices.reduce((a, b) => a + b, 0) / prices.length;
  let peakLater = false;
  const minW = new Array(prices.length);
  for (let t = prices.length - 1; t >= 0; t -= 1) {
    const buy = Math.min(prices[t], solarExp(t));
    const sellValue = bestSell * dischargeEff;
    const hit = peakLater ? effs[0] : effs.find(([, eff]) => eff > 0 && sellValue - (buy / eff) >= cycleCost);
    if (!hit) minW[t] = Infinity;
    else minW[t] = hit === effs[0] ? 0 : hit[0];
    bestSell = Math.max(bestSell, prices[t], allowExport ? exp(t) : -Infinity);
    if (overLimitNet(netAt(t))) peakLater = true;
  }
  return minW;
};

const solarMinWFor = ({
  bats, prices, exportPrices, solarExportPrices = null, netAt, cycleCost, minimizeGrid, allowExport, leftPrice = null,
}) => {
  if (minimizeGrid && !(cycleCost > 0)) return null;
  const curves = bats.map((b) => steadyOf(b).charge);
  return solarMinW({
    prices,
    exportPrices,
    solarExportPrices,
    netAt,
    cycleCost,
    chargeEffAt: (w) => Math.max(0, ...curves.filter((c) => w <= c.maxW).map((c) => c.eff(w))),
    maxChargeW: Math.max(0, ...curves.map((c) => c.maxW)),
    dischargeEff: Math.max(...bats.flatMap((b) => b.dischargeSpeeds.map((sp) => sp.eff))),
    allowExport,
    leftPrice,
  });
};

const stayValue = (value, drain, l) => {
  if (!drain) return value[l];
  const x = l - drain[l];
  if (x <= 0) return value[0];
  const i = Math.floor(x);
  const f = x - i;
  return f > 0 ? ((1 - f) * value[i]) + (f * value[i + 1]) : value[i];
};

const dpSlot = (value, next, pol, levels, base, up, costUp, down, costDown, lim) => {
  const {
    hours, step, cA, cB, dA, dB, drain,
  } = lim;
  const limC = !Number.isNaN(cA);
  const limD = !Number.isNaN(dA);
  for (let l = 0; l <= levels; l += 1) {
    let best = base + stayValue(value, drain, l);
    let bestTo = l;
    for (let k = 1; k <= costUp.length && l + k <= levels; k += 1) {
      if (limC && k > 1 && up[k - 1] * 1000 > hours * (cA - (cB * (l + (k / 2)) * step))) break;
      const cost = costUp[k - 1];
      if (!Number.isNaN(cost)) {
        const c = cost + value[l + k];
        if (c < best - 1e-12) {
          best = c;
          bestTo = l + k;
        }
      }
    }
    for (let k = 1; k <= costDown.length && l - k >= 0; k += 1) {
      if (limD && k > 1 && down[k - 1] * 1000 > hours * (dA + (dB * (l - (k / 2)) * step))) break;
      const cost = costDown[k - 1];
      if (!Number.isNaN(cost)) {
        const c = cost + value[l - k];
        if (c < best - 1e-12) {
          best = c;
          bestTo = l - k;
        }
      }
    }
    next[l] = best;
    pol[l] = bestTo;
  }
};

const solve = ({
  prices,
  exportPrices = null,
  solarExportPrices = null,
  priceInterval = 60,
  minPriceDelta = 0.1,
  soc = 0,
  startMinute = 0,
  batCapacity = 5.05,
  homePowerUsage = 300,
  net = null,
  peakWindowMin = 15,
  allowGridCharge = true,
  allowExport = true,
  minimizeGrid = false,
  wearCost = 0,
  chargeSpeeds = [{ power: 2200, eff: 0.9 }, { power: 1050, eff: 0.95 }],
  dischargeSpeeds = [{ power: 1550, eff: 0.92 }, { power: 765, eff: 0.96 }],
  socBounds = null,
  chargeLimit = null,
  dischargeLimit = null,
  batteries = null,
  taxRefund = null,
  batterySplit = 'efficient',
  idleW = 0,
  running = 0,
  candidates = null,
  endPrice = null,
  solarFirst = false,
}) => {
  const cycleCost = cycleCostFor({ minPriceDelta, wearCost, minimizeGrid });
  const tr = taxRefund && taxRefund.perKwh > 0 ? taxRefund : null;
  const trBuy = tr ? tr.perKwh : 0;
  const trSell = tr ? tr.c * tr.perKwh : 0;
  const monthOf = (t) => (tr && Number.isInteger(tr.nextMonthIdx) && t >= tr.nextMonthIdx ? 1 : 0);
  const bonus = [{ c: 0, d: 0 }, { c: 0, d: 0 }];
  const fc = cycleCost * 0.5;
  const bats = (batteries || [{
    soc, batCapacity, chargeSpeeds, dischargeSpeeds, socBounds, chargeLimit, dischargeLimit, idleW, running,
  }]).map((b) => ({
    ...b,
    idleW: Math.max(0, Number(b.idleW) || 0),
    startKwh: ((Number(b.soc) || 0) / 100) * b.batCapacity,
    maxChargeW: Math.max(0, ...b.chargeSpeeds.map((s) => s.power)),
    maxDischargeW: Math.max(0, ...b.dischargeSpeeds.map((s) => s.power)),
    effCharge: BatterySplit.efficientSpeed(b.chargeSpeeds),
    effDischarge: BatterySplit.efficientSpeed(b.dischargeSpeeds),
  }));

  const sumSpeeds = (key) => {
    const ranked = bats.map((b) => [...b[key]].sort((x, y) => y.power - x.power));
    const n = Math.max(...ranked.map((r) => r.length));
    return Array.from({ length: n }, (_, k) => {
      const at = ranked.map((r) => r[Math.min(k, r.length - 1)]).filter(Boolean);
      const power = at.reduce((a, s) => a + s.power, 0);
      return { power, eff: at.reduce((a, s) => a + (s.power * s.eff), 0) / power };
    });
  };
  const capKwh = bats.reduce((a, b) => a + b.batCapacity, 0);
  const startKwh = bats.reduce((a, b) => a + b.startKwh, 0);
  const vChargeSpeeds = sumSpeeds('chargeSpeeds');
  const vDischargeSpeeds = sumSpeeds('dischargeSpeeds');
  const maxChargeW = Math.max(0, ...vChargeSpeeds.map((s) => s.power));
  const maxDischargeW = Math.max(0, ...vDischargeSpeeds.map((s) => s.power));
  const chargeEff = effCurve(vChargeSpeeds);
  const dischargeEff = effCurve(vDischargeSpeeds);
  const groupLimit = (key) => {
    if (!bats.some((b) => b[key])) return null;
    if (bats.some((b) => !b[key])) return null;
    return {
      a: bats.reduce((acc, b) => acc + b[key].a, 0),
      b: bats.reduce((acc, b) => acc + ((b[key].b * b.batCapacity) / capKwh), 0),
    };
  };
  const limC = groupLimit('chargeLimit');
  const limD = groupLimit('dischargeLimit');

  const intervalsPerHour = 60 / priceInterval;
  const calcPrices = prices.slice(0, Math.ceil(48 * intervalsPerHour));
  const calcExport = (exportPrices && exportPrices.length > 0) ? exportPrices.slice(0, calcPrices.length) : calcPrices;
  const exportAt = (t) => (calcExport[t] !== undefined ? calcExport[t] : calcPrices[t]);
  const givenSolarExport = solarExportPrices && solarExportPrices.length > 0 ? solarExportPrices.slice(0, calcPrices.length) : null;
  const calcSolarExport = solarFirst ? solarFirstPrices(calcPrices, cycleCost) : givenSolarExport;
  const solarExportAt = (t) => (calcSolarExport && calcSolarExport[t] !== undefined ? calcSolarExport[t] : exportAt(t));
  const fixedNet = {
    surplusW: Math.max(0, -homePowerUsage),
    deficitW: Math.max(0, homePowerUsage),
    usableSurplusW: Math.max(0, -homePowerUsage),
    usableDeficitW: Math.max(0, homePowerUsage),
    limitW: null,
    penaltyPerKw: null,
    exportLimitW: null,
  };
  const netAt = (t) => ({ ...fixedNet, ...((Array.isArray(net) && net[t]) || {}) });
  const maxDischargeEffAll = Math.max(...vDischargeSpeeds.map((s) => s.eff), 0);
  const pen = minimizeGrid ? gridKwhPenalty(calcPrices, calcExport) : 0;
  const leftPrice = !minimizeGrid && Number.isFinite(endPrice) ? endPrice : null;
  const meanPrice = leftPrice ?? (calcPrices.reduce((a, b) => a + b, 0) / calcPrices.length + pen);
  const terminalValuePerKwh = Math.max(0, (meanPrice * maxDischargeEffAll) - fc);
  const bigPenalty = 10 * (Math.max(...calcPrices.map((p) => Math.abs(p)), 0.1) + pen);
  const windowHours = Math.max(0.25, peakWindowMin / 60);
  const solarMin = solarMinWFor({
    bats, prices: calcPrices, exportPrices: calcExport, solarExportPrices: calcSolarExport, netAt, cycleCost, minimizeGrid, allowExport, leftPrice,
  });

  const levels = Math.min(MAX_LEVELS, Math.max(MIN_LEVELS, Math.round(capKwh / LEVEL_KWH)));
  const step = capKwh / levels;
  const startLevel = Math.min(levels, Math.max(0, Math.round(startKwh / step)));
  const T = calcPrices.length;
  const idles = bats.map((b) => b.idleW).filter((w) => w > 0);
  const firstIdleW = idles.length ? Math.min(...idles) : 0;
  const restIdleW = idles.reduce((a, w) => a + w, 0) - firstIdleW;
  const idleKwhAt = (kwh, hours) => (kwh > 0 ? Math.min(kwh, ((firstIdleW + (restIdleW * (kwh / capKwh))) * hours) / 1000) : 0);
  const lowW = {
    charge: Math.min(...vChargeSpeeds.map((sp) => sp.power)),
    discharge: Math.min(...vDischargeSpeeds.map((sp) => sp.power)),
  };
  const runWOf = (s, charging, follow = charging ? s.followC : s.followD) => {
    if (!firstIdleW) return 0;
    const low = charging ? lowW.charge : lowW.discharge;
    if (follow === null) return low;
    const needW = ((charging ? s.usableSurplusKwh : s.usableDeficitKwh) * 1000) / s.hours;
    return Math.min(low, Math.round(needW / RUN_STEP_W) * RUN_STEP_W);
  };
  const drainCache = new Map();
  const drainFor = (hours) => {
    if (!firstIdleW) return null;
    if (!drainCache.has(hours)) drainCache.set(hours, Float64Array.from({ length: levels + 1 }, (_, l) => idleKwhAt(l * step, hours) / step));
    return drainCache.get(hours);
  };

  const slots = calcPrices.map((price, t) => {
    const n = netAt(t);
    const part = t !== 0 ? 1 : (priceInterval - (startMinute % priceInterval)) / priceInterval;
    const hours = part * (priceInterval / 60);
    const kwh = (w) => (Math.max(0, Number(w) || 0) * hours) / 1000;
    const hasLimit = Number.isFinite(n.limitW) && n.limitW !== null;
    const hasExportLimit = Number.isFinite(n.exportLimitW) && n.exportLimitW !== null;
    const minSolarW = solarMin ? solarMin[t] : 0;
    return {
      price: price + pen,
      exportPrice: exportAt(t) - pen,
      solarExportPrice: solarExportAt(t) - pen,
      hours,
      surplusKwh: kwh(n.surplusW),
      deficitKwh: kwh(n.deficitW),
      usableSurplusKwh: (Number(n.usableSurplusW) || 0) >= minSolarW ? Math.min(kwh(n.usableSurplusW), kwh(n.surplusW)) : 0,
      usableDeficitKwh: Math.min(kwh(n.usableDeficitW), kwh(n.deficitW)),
      limitKwh: hasLimit ? kwh(n.limitW) : Infinity,
      exportLimitKwh: hasExportLimit ? kwh(n.exportLimitW) : Infinity,
      penaltyPerKwh: hasLimit ? ((Number.isFinite(n.penaltyPerKw) && n.penaltyPerKw) || bigPenalty) / windowHours : 0,
      usableSurplusW: Number(n.usableSurplusW) || 0,
      usableDeficitW: Number(n.usableDeficitW) || 0,
      noCharge: minSolarW === Infinity,
      minSolarW,
      month: monthOf(t),
    };
  });

  const best = (a, b) => {
    if (a === null) return b;
    return b === null ? a : Math.min(a, b);
  };
  const buyOf = (s) => best(s.usableSurplusKwh > EPS_KWH ? Math.min(s.price, s.solarExportPrice) : null, allowGridCharge ? s.price : null);
  const sellOf = (s) => {
    const home = s.usableDeficitKwh > EPS_KWH ? Math.max(s.price, s.exportPrice) : null;
    const grid = allowExport ? s.exportPrice : null;
    if (home === null) return grid;
    return grid === null ? home : Math.max(home, grid);
  };
  const pays = gridPays({
    prices: slots.map((s) => s.price - trBuy),
    exportPrices: slots.map((s) => s.exportPrice + trSell),
    buy: slots.map(buyOf),
    sell: slots.map(sellOf),
    overLimit: slots.map((s) => s.deficitKwh > s.limitKwh),
    allowGridCharge,
    allowExport,
    chargeEff: Math.max(...vChargeSpeeds.map((sp) => sp.eff), 0),
    dischargeEff: maxDischargeEffAll,
    fc,
    terminal: terminalValuePerKwh,
  });
  const steady = bats.map(steadyOf);
  const bestEff = {
    charge: Math.max(...vChargeSpeeds.map((sp) => sp.eff), 0),
    discharge: maxDischargeEffAll,
  };
  const firstLowW = {
    charge: Math.min(...bats.flatMap((b) => b.chargeSpeeds.map((sp) => sp.power))),
    discharge: Math.min(...bats.flatMap((b) => b.dischargeSpeeds.map((sp) => sp.power))),
  };
  const groupFollow = (dir, kwhIn, hours) => {
    const effs = steady.map((c) => followEff(c[dir], (kwhIn * 1000) / hours)).filter((e) => e !== null);
    return effs.length ? Math.round(Math.max(...effs) * 100) / 100 : null;
  };
  slots.forEach((s, t) => {
    const followC = groupFollow('charge', s.usableSurplusKwh, s.hours);
    const followD = groupFollow('discharge', s.usableDeficitKwh, s.hours);
    s.followC = pays.gridCharge[t] ? null : followC;
    s.followD = pays.exportTo[t] ? null : followD;
    s.lowC = pays.gridCharge[t] && followC !== null && followC <= bestEff.charge - MIN_FOLLOW_GAP ? followC : null;
    s.lowD = pays.exportTo[t] && followD !== null && followD <= bestEff.discharge - MIN_FOLLOW_GAP ? followD : null;
  });
  const ownKwh = (s, charging) => (charging ? s.usableSurplusKwh : s.usableDeficitKwh);
  const follows = (s, ac, charging) => (charging ? s.lowC : s.lowD) !== null && ac <= ownKwh(s, charging) + step;
  const followOf = (s, ac, charging, low = follows(s, ac, charging)) => {
    if (low) return charging ? s.lowC : s.lowD;
    return charging ? s.followC : s.followD;
  };
  const ownPart = (s, ac, charging, low = follows(s, ac, charging)) => {
    const own = Math.min(ac, ownKwh(s, charging));
    if ((charging ? s.lowC : s.lowD) === null || low) return own;
    return own * Math.min(1, (ac * 1000) / s.hours / (charging ? firstLowW.charge : firstLowW.discharge));
  };

  const acCache = new Map();
  const movesDir = (hours, follow, charging, runW) => {
    const key = `${charging ? 'c' : 'd'}|${hours}|${follow}|${runW}`;
    if (acCache.has(key)) return acCache.get(key);
    const base = charging ? chargeEff : dischargeEff;
    const eff = follow === null ? base : (w) => Math.min(base(w), follow);
    const list = [];
    for (let k = 1; k <= levels; k += 1) {
      const ac = acFor(k * step, hours, charging ? maxChargeW : maxDischargeW, eff, charging, (firstIdleW * hours) / 1000, runW);
      if (ac === null) break;
      list.push(ac);
    }
    const moves = Float64Array.from(list);
    acCache.set(key, moves);
    return moves;
  };
  const slotMoves = (s, charging) => {
    const moves = movesDir(s.hours, charging ? s.followC : s.followD, charging, runWOf(s, charging));
    const low = charging ? s.lowC : s.lowD;
    if (low === null) return { moves, lowN: 0 };
    const slow = movesDir(s.hours, low, charging, runWOf(s, charging, low));
    let lowN = 0;
    while (lowN < Math.min(slow.length, moves.length) && follows(s, charging ? slow[lowN] : moves[lowN], charging)) lowN += 1;
    return { moves: moves.map((ac, k) => (k < lowN ? slow[k] : ac)), lowN };
  };
  const movesFor = (s) => {
    if (!s.moves) {
      const up = slotMoves(s, true);
      const down = slotMoves(s, false);
      s.moves = {
        up: up.moves, down: down.moves, lowUp: up.lowN, lowDown: down.lowN,
      };
    }
    return s.moves;
  };

  const slotCost = (s, a, d, low = undefined) => {
    const gridBuy = s.usableSurplusKwh > EPS_KWH ? Math.max(s.price, s.solarExportPrice) : s.price;
    const gridSell = s.usableDeficitKwh > EPS_KWH ? Math.min(s.price, s.exportPrice) : s.exportPrice;
    let cost = 0;
    let importKwh = s.deficitKwh;
    let exportKwh = s.surplusKwh;
    if (a > 0) {
      const fromSurplus = ownPart(s, a, true, low);
      const fromGrid = a - fromSurplus;
      if (fromGrid > EPS_KWH && !allowGridCharge) return null;
      cost += (fromSurplus * s.solarExportPrice) + (fromGrid * gridBuy) + (a * fc);
      if (tr && fromGrid > EPS_KWH) cost -= fromGrid * bonus[s.month].c;
      importKwh += fromGrid;
      exportKwh -= fromSurplus;
    }
    if (d > 0) {
      const toHome = ownPart(s, d, false, low);
      const toGrid = d - toHome;
      if (toGrid > EPS_KWH && !allowExport) return null;
      cost -= (toHome * s.price) + (toGrid * gridSell) - (d * fc);
      if (tr && toGrid > EPS_KWH) cost -= toGrid * bonus[s.month].d;
      importKwh -= toHome;
      exportKwh += toGrid;
    }
    if (importKwh > s.limitKwh) cost += (importKwh - s.limitKwh) * s.penaltyPerKwh;
    if (exportKwh > s.exportLimitKwh) cost += ((exportKwh - s.exportLimitKwh) * bigPenalty) / windowHours;
    return cost;
  };

  let value = new Float64Array(levels + 1);
  let next = new Float64Array(levels + 1);
  const policy = Array.from({ length: T }, () => new Uint16Array(levels + 1));
  const bounds = bats.length === 1 ? bats[0].socBounds || null : null;
  const costsOf = (s, moves, charging, lowN) => {
    const costs = new Float64Array(moves.length);
    for (let k = 0; k < moves.length; k += 1) {
      const c = charging ? slotCost(s, moves[k], 0, k < lowN) : slotCost(s, 0, moves[k], k < lowN);
      costs[k] = c === null || (firstIdleW && moves[k] <= EPS_KWH) ? NaN : c;
    }
    return costs;
  };
  const lim = {
    hours: 0,
    step,
    cA: limC ? limC.a : NaN,
    cB: limC ? limC.b : NaN,
    dA: limD ? limD.a : NaN,
    dB: limD ? limD.b : NaN,
    drain: null,
  };
  const backward = () => {
    for (let l = 0; l <= levels; l += 1) value[l] = -terminalValuePerKwh * l * step;
    for (let t = T - 1; t >= 0; t -= 1) {
      const s = slots[t];
      if (bounds && bounds[t]) {
        for (let l = 0; l <= levels; l += 1) value[l] += bigPenalty * boundMissKwh(bounds[t], l * step, capKwh);
      }
      const {
        up, down, lowUp, lowDown,
      } = movesFor(s);
      lim.hours = s.hours;
      lim.drain = drainFor(s.hours);
      dpSlot(value, next, policy[t], levels, slotCost(s, 0, 0), up, costsOf(s, up, true, lowUp), down, costsOf(s, down, false, lowDown), lim);
      [value, next] = [next, value];
    }
  };
  const gridVolumes = () => {
    let lvl = startLevel;
    let pos = startLevel;
    const out = [{ a: tr.a || 0, e: tr.e || 0 }, { a: 0, e: 0 }];
    for (let t = 0; t < T; t += 1) {
      const s = slots[t];
      const to = policy[t][lvl];
      const {
        up, down, lowUp, lowDown,
      } = movesFor(s);
      if (to > lvl) out[s.month].a += up[to - lvl - 1] - ownPart(s, up[to - lvl - 1], true, to - lvl <= lowUp);
      if (to < lvl) out[s.month].e += down[lvl - to - 1] - ownPart(s, down[lvl - to - 1], false, lvl - to <= lowDown);
      const drain = to === lvl ? drainFor(s.hours) : null;
      pos = Math.max(0, pos + (to - lvl) - (drain ? drain[lvl] : 0));
      lvl = Math.round(pos);
    }
    return out;
  };
  const shares = [{ s: 0.5, lo: 0, hi: 1 }, { s: 0.5, lo: 0, hi: 1 }];
  for (let pass = 0; pass < (tr ? REFUND_PASSES : 1); pass += 1) {
    if (tr) {
      shares.forEach((sh, m) => {
        bonus[m].c = sh.s * tr.perKwh;
        bonus[m].d = (1 - sh.s) * tr.c * tr.perKwh;
      });
    }
    backward();
    if (!tr || pass === REFUND_PASSES - 1) break;
    gridVolumes().forEach((vol, m) => {
      const sh = shares[m];
      if (vol.a > tr.c * vol.e) sh.hi = sh.s;
      else sh.lo = sh.s;
      sh.s = (sh.lo + sh.hi) / 2;
    });
  }

  const scoreOf = (plans) => {
    let traded = 0;
    let kwh = Math.min(capKwh, startKwh);
    let cost = 0;
    slots.forEach((s, t) => {
      const sumW = plans.reduce((acc, p) => acc + (p[t] ? p[t].power : 0), 0);
      const idleKwh = (firstIdleW * s.hours) / 1000;
      const charging = sumW > 0;
      const w = Math.min(Math.abs(sumW), charging ? maxChargeW : maxDischargeW);
      let ac = (w * s.hours) / 1000;
      let low = false;
      if (charging && !allowGridCharge) ac = Math.min(ac, s.usableSurplusKwh);
      if (!charging && !allowExport) ac = Math.min(ac, s.usableDeficitKwh);
      if (ac <= EPS_KWH) {
        ac = 0;
        kwh -= idleKwhAt(kwh, s.hours);
      } else {
        low = follows(s, ac, charging) && !(charging && plans.some((p) => p[t] && p[t].block === 'charge'));
        const follow = followOf(s, ac, charging, low);
        const base = (charging ? chargeEff : dischargeEff)(w);
        const eff = follow === null ? base : Math.min(base, follow);
        const dc = dcOf(ac, eff, charging, idleKwh, idleKwh * restShare((ac * 1000) / s.hours, runWOf(s, charging, follow)));
        if (charging) kwh = Math.min(capKwh, Math.max(0, kwh + dc));
        else {
          if (dc > kwh) ac = Math.max(0, Math.min(kwh * eff, kwh - idleKwh));
          kwh = Math.max(0, kwh - dc);
        }
      }
      cost += slotCost(s, charging ? ac : 0, charging ? 0 : ac, low) || 0;
      traded += ac * Math.abs(calcPrices[t]);
      if (bounds && bounds[t]) cost += bigPenalty * boundMissKwh(bounds[t], kwh, capKwh);
    });
    return { cost: cost - (terminalValuePerKwh * kwh), traded };
  };

  const stored = bats.map((b) => b.startKwh);
  const used = bats.map((b) => Number(b.cycles) || 0);
  const costClass = BatteryUse.costClasses(bats.map((b) => ({
    wear: b.wear ?? wearCost, effC: b.effCharge.eff, effD: b.effDischarge.eff,
  })), BatteryUse.refPrice(calcPrices));
  const results = bats.map(() => ({}));
  const lastW = bats.map((b) => Number(b.running) || 0);
  let level = startLevel;
  let pos = startLevel;
  for (let t = 0; t < T; t += 1) {
    const s = slots[t];
    const to = policy[t][level];
    const { up, down, lowUp } = movesFor(s);
    const wantA = to > level ? up[to - level - 1] : 0;
    const wantD = to < level ? down[level - to - 1] : 0;
    const dcKwh = (to - level) * step;
    const groupAc = wantA || wantD;
    const totalW = (groupAc * 1000) / s.hours;
    const charging = dcKwh > 0;
    const share = Math.abs(dcKwh) > 0 && totalW > 0 ? BatterySplit.split(bats.map((b, i) => {
      const energy = charging ? b.batCapacity - stored[i] : stored[i];
      const lim = charging ? b.chargeLimit : b.dischargeLimit;
      const taperW = lim ? Math.max(0, lim.a + ((charging ? -1 : 1) * lim.b * stored[i])) : Infinity;
      return {
        socPct: (100 * stored[i]) / b.batCapacity,
        speed: charging ? b.effCharge : b.effDischarge,
        maxW: Math.min(charging ? b.maxChargeW : b.maxDischargeW, (energy / Math.abs(dcKwh)) * totalW, taperW),
        active: charging ? lastW[i] > 0 : lastW[i] < 0,
        costClass: costClass[i],
        cycles: used[i],
        capKwh: b.batCapacity,
      };
    }), totalW, charging, undefined, batterySplit) : bats.map(() => 0);
    const totalShare = share.reduce((acc, v) => acc + v, 0);
    const able = bats.length > 1 && totalShare < totalW * 0.999 ? totalShare / totalW : 1;
    const a = wantA * able;
    const d = wantD * able;
    pos += (to - level) * able;
    const pulseCharge = s.lowC !== null && to - level > lowUp;
    const gridCharge = pulseCharge || a - Math.min(a, s.usableSurplusKwh) > (s.usableSurplusKwh > EPS_KWH ? step : EPS_KWH);
    const gridExport = d - Math.min(d, s.usableDeficitKwh) > (s.usableDeficitKwh > EPS_KWH ? step : EPS_KWH);
    const homePart = d > 0 && s.usableDeficitKwh - d > Math.max(step, PART_SHARE * s.usableDeficitKwh);
    const sign = dcKwh > 0 ? 1 : -1;
    const lost = bats.map(() => 0);
    bats.forEach((b, i) => {
      const part = totalShare > 0 ? (able * share[i]) / totalShare : 0;
      stored[i] = Math.min(b.batCapacity, Math.max(0, stored[i] + (sign * part * Math.abs(dcKwh))));
      used[i] += (part * Math.abs(dcKwh)) / (2 * b.batCapacity);
      if (part === 0 && b.idleW && stored[i] > 0) {
        lost[i] = Math.min(stored[i], (b.idleW * s.hours) / 1000);
        stored[i] -= lost[i];
      }
      const acKwh = part * groupAc;
      const power = (acKwh * 1000) / s.hours < 10 ? 0 : Math.round(sign * ((acKwh * 1000) / s.hours));
      let block;
      let quiet = false;
      if (power > 0) block = gridCharge ? 'charge' : 'hold';
      else if (power < 0) block = gridExport ? 'discharge' : 'xom';
      else ({ block, quiet = false } = zeroPowerBlock(s, stored[i], minimizeGrid || !s.noCharge));
      const durationMin = Math.round(s.hours * 60);
      results[i][t] = {
        power,
        duration: power ? durationMin : 0,
        soc: Math.min(100, Math.max(0, Math.round(100 * (stored[i] / b.batCapacity)))),
        price: calcPrices[t],
        exportPrice: exportAt(t),
        block,
        ...(quiet ? { quiet: true } : {}),
        ...(block === 'xom' && homePart ? { homeCapW: -power } : {}),
        ...solarFields(s.minSolarW),
      };
      lastW[i] = power;
    });
    pos = Math.max(0, pos - (lost.reduce((acc, v) => acc + v, 0) / step));
    level = Math.round(pos);
  }
  const plans = joinCharges(bridgeGaps(results, { priceInterval, limited: (t) => Number.isFinite(netAt(t).limitW) }), {
    priceInterval, startMinute, netAt, minimizeGrid, running: bats.map((b) => b.running), bounded: bats.map((b) => !!b.socBounds),
  });
  return candidates ? { plans, score: scoreOf(plans), scores: candidates.map(scoreOf) } : plans;
};

const plan = (options) => solve({ ...options, batteries: null })[0];
const planEach = (options) => solve(options);
const SWAP_SHARE = 0.01;
const cheapest = (options, plans) => {
  if (!(options.batteries || [options]).some((b) => b.idleW > 0)) return plans;
  const own = solve({ ...options, candidates: [plans] });
  const [given] = own.scores;
  const margin = SWAP_SHARE * Math.max(own.score.traded, given.traded);
  return given.cost - own.score.cost > margin ? own.plans : plans;
};

const idlePlan = ({
  prices, exportPrices = null, priceInterval = 60, soc = 0, batteries = null,
}) => {
  const n = Math.min(prices.length, Math.ceil(48 * (60 / priceInterval)));
  const plan = (pct) => Object.fromEntries(Array.from({ length: n }, (_, t) => [t, {
    power: 0,
    duration: 0,
    soc: Math.round(Number(pct) || 0),
    price: prices[t],
    exportPrice: exportPrices && exportPrices[t] !== undefined ? exportPrices[t] : prices[t],
    block: 'idle',
  }]));
  return batteries ? batteries.map((b) => plan(b.soc)) : plan(soc);
};

module.exports = {
  plan,
  planEach,
  cheapest,
  idlePlan,
  effCurve,
  gridKwhPenalty,
  cycleCostFor,
  solarMinW,
  solarMinWFor,
  steadyOf,
  followEff,
  MIN_FOLLOW_GAP,
  gridPays,
  solarFields,
  solarFirstPrices,
  steadyEffCurve,
  zeroPowerBlock,
  bridgeGaps,
  joinCharges,
  PART_SHARE,
};
