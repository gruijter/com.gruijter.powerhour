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

// The plan while a forced battery mode is on: what the battery will really do, slot by slot, until the mode ends.
// After that the normal planner takes over from the charge level the forced part ends with.

const FORCED_MODES = ['hold', 'idle', 'charge', 'discharge'];
const PLAN_HOURS = 48;
const MIN_W = 10;

const maxOf = (speeds) => Math.max(0, ...(speeds || []).map((s) => s.power));
const effAt = (speeds, w) => {
  const list = [...(speeds || [])].sort((a, b) => b.power - a.power);
  if (!list.length) return 1;
  const fit = list.filter((s) => s.power >= w).pop() || list[0];
  return fit.eff > 0 ? fit.eff : 1;
};

const slotCount = (options) => Math.min(options.prices.length, Math.ceil(PLAN_HOURS * (60 / options.priceInterval)));

// Number of plan slots the forced mode covers: up to and including the slot the mode ends in.
const forcedSlots = ({
  untilMs, startMs, priceInterval, slots,
}) => {
  if (!untilMs) return slots;
  const slotMs = priceInterval * 60 * 1000;
  return Math.max(0, Math.min(slots, Math.ceil((untilMs - startMs) / slotMs)));
};

const batteriesOf = (options) => options.batteries || [{
  soc: options.soc, batCapacity: options.batCapacity, chargeSpeeds: options.chargeSpeeds, dischargeSpeeds: options.dischargeSpeeds,
}];

// Simulates the forced part. Returns per battery the slots and the charge level (plan %) it ends with.
const simulate = (options, mode, slots) => {
  const bats = batteriesOf(options).map((b) => ({
    capKwh: Number(b.batCapacity) || 0,
    kwh: ((Number(b.soc) || 0) / 100) * (Number(b.batCapacity) || 0),
    maxChargeW: maxOf(b.chargeSpeeds),
    maxDischargeW: maxOf(b.dischargeSpeeds),
    chargeSpeeds: b.chargeSpeeds,
    dischargeSpeeds: b.dischargeSpeeds,
    slots: {},
  }));
  const { prices, exportPrices, priceInterval } = options;
  const startMinute = Number(options.startMinute) || 0;
  const net = Array.isArray(options.net) ? options.net : [];
  const fixedSurplusW = Math.max(0, -(Number(options.homePowerUsage) || 0));
  for (let t = 0; t < slots; t += 1) {
    const part = t !== 0 ? 1 : (priceInterval - (startMinute % priceInterval)) / priceInterval;
    const hours = (priceInterval / 60) * part;
    const n = net[t] || {};
    let surplusW = mode === 'hold' ? Math.max(0, Number(n.usableSurplusW !== undefined ? n.usableSurplusW : fixedSurplusW) || 0) : 0;
    bats.forEach((b) => {
      let power = 0;
      if (hours > 0 && b.capKwh > 0) {
        if (mode === 'charge' || mode === 'hold') {
          const wantW = mode === 'charge' ? b.maxChargeW : Math.min(b.maxChargeW, surplusW);
          const eff = effAt(b.chargeSpeeds, wantW);
          const roomAcKwh = (b.capKwh - b.kwh) / eff;
          power = Math.min(wantW, (roomAcKwh * 1000) / hours);
          b.kwh = Math.min(b.capKwh, b.kwh + ((power * hours) / 1000) * eff);
          if (mode === 'hold') surplusW = Math.max(0, surplusW - power);
        } else if (mode === 'discharge') {
          const eff = effAt(b.dischargeSpeeds, b.maxDischargeW);
          const availAcKwh = b.kwh * eff;
          power = -Math.min(b.maxDischargeW, (availAcKwh * 1000) / hours);
          b.kwh = Math.max(0, b.kwh + ((power * hours) / 1000) / eff);
        }
      }
      power = Math.abs(power) < MIN_W ? 0 : Math.round(power);
      let block = mode;
      if (!power && (mode === 'charge' || mode === 'discharge')) block = 'idle';
      b.slots[t] = {
        power,
        duration: power ? Math.round(hours * 60) : 0,
        soc: b.capKwh > 0 ? Math.min(100, Math.max(0, Math.round((100 * b.kwh) / b.capKwh))) : 0,
        price: prices[t],
        exportPrice: exportPrices && exportPrices[t] !== undefined ? exportPrices[t] : prices[t],
        block,
      };
    });
  }
  return bats.map((b) => ({ slots: b.slots, endSoc: b.capKwh > 0 ? (100 * b.kwh) / b.capKwh : 0 }));
};

// The options for the planner from slot k on: per-slot inputs shifted, start at the forced part's end level.
const restOptions = (options, k, endSocs) => {
  const rest = { ...options, startMinute: 0 };
  delete rest.forced;
  ['prices', 'exportPrices', 'solarExportPrices', 'net'].forEach((key) => {
    if (Array.isArray(options[key])) rest[key] = options[key].slice(k);
  });
  if (options.socBounds) {
    const bounds = Object.entries(options.socBounds).filter(([i]) => Number(i) >= k).map(([i, v]) => [Number(i) - k, v]);
    rest.socBounds = bounds.length ? Object.fromEntries(bounds) : null;
  }
  if (options.taxRefund && Number.isInteger(options.taxRefund.nextMonthIdx)) {
    rest.taxRefund = { ...options.taxRefund, nextMonthIdx: Math.max(0, options.taxRefund.nextMonthIdx - k) };
  }
  if (options.batteries) rest.batteries = options.batteries.map((b, i) => ({ ...b, soc: endSocs[i] }));
  else rest.soc = endSocs[0];
  return rest;
};

// options.forced = { mode, slots }. planRest(options) plans the rest with the normal planner, in the same shape.
// Returns an array (one plan per battery) when options.batteries is set, else one plan.
const plan = (options, planRest) => {
  const total = slotCount(options);
  const k = Math.min(total, Math.max(0, options.forced.slots));
  const forced = simulate(options, options.forced.mode, k);
  const group = !!options.batteries;
  let rest = null;
  if (k < total) {
    const out = planRest(restOptions(options, k, forced.map((f) => f.endSoc)));
    rest = group ? out : [out];
  }
  const merged = forced.map((f, i) => {
    const result = { ...f.slots };
    if (rest) {
      Object.entries(rest[i]).forEach(([t, slot]) => {
        if (Number(t) + k < total) result[Number(t) + k] = slot;
      });
    }
    return result;
  });
  return group ? merged : merged[0];
};

module.exports = {
  FORCED_MODES,
  forcedSlots,
  plan,
  restOptions,
  simulate,
};
