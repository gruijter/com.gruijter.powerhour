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

const TimeHelpers = require('./TimeHelpers');

const NL_ZONE = '10YNL----------L';
const DEFAULT_LOSS = 1.1;
const MAX_LOSS = 2;
const QUARTER_MIN = 15;
const PERIODS = ['this_month', 'last_month', 'this_year', 'last_year'];
const CAPS = PERIODS.map((p) => `meter_money_${p}.tax_refund`);

const applies = (settings = {}, country = null) => (settings.commodity || 'power') === 'power'
  && (settings.biddingZone === NL_ZONE || (settings.tariffType === 'fixed' && country === 'NL'));

const lossOf = (settings = {}) => {
  const c = Number(settings.taxCorrectionLoss);
  return Number.isFinite(c) && c >= 1 ? Math.min(MAX_LOSS, c) : DEFAULT_LOSS;
};

const refundPerKwh = (settings = {}, country = null) => {
  if (!settings.taxCorrection || !applies(settings, country)) return null;
  const own = String(settings.formula || '').trim();
  if (own && !/\btax\b/.test(own)) return null;
  const tax = Number(settings.tax);
  if (!(tax > 0)) return null;
  const vat = Number(settings.vat) || 0;
  return settings.taxInclVat ? tax : tax * (1 + vat / 100);
};

const configOf = (settings, country) => {
  const perKwh = refundPerKwh(settings, country);
  return perKwh ? { perKwh: Math.round(perKwh * 100000) / 100000, c: lossOf(settings) } : null;
};

const monthKey = (ms, tz) => {
  const d = TimeHelpers.toLocalDate(new Date(ms), tz);
  return (d.getFullYear() * 12) + d.getMonth();
};

const yearKey = (ms, tz) => TimeHelpers.toLocalDate(new Date(ms), tz).getFullYear();

const createState = () => ({
  q: null,
  snap: null,
  monthKey: null,
  yearKey: null,
  a: 0,
  e: 0,
  refundKwh: 0,
  money: {
    month: 0, lastMonth: 0, year: 0, lastYear: 0,
  },
});

const grown = (before, now) => (Number.isFinite(before) && Number.isFinite(now) ? Math.max(0, now - before) : null);

const quarterVolumes = (prev, now) => {
  const imp = grown(prev.imp, now.imp);
  const exp = grown(prev.exp, now.exp);
  if (imp === null || exp === null) return null;
  const bats = (now.bats || []).map((b) => {
    const old = (prev.bats || []).find((p) => p.id === b.id);
    return {
      id: b.id,
      ch: old ? grown(old.ch, b.ch) || 0 : 0,
      dis: old ? grown(old.dis, b.dis) || 0 : 0,
    };
  });
  const ch = bats.reduce((s, b) => s + b.ch, 0);
  const dis = bats.reduce((s, b) => s + b.dis, 0);
  return {
    a: Math.min(imp, ch), e: Math.min(exp, dis), bats,
  };
};

const refundKwh = (a, e, c) => Math.max(0, Math.min(c * e, a));

const rollTo = (state, ms, tz) => {
  const mk = monthKey(ms, tz);
  const yk = yearKey(ms, tz);
  const money = { ...state.money };
  let rolled = false;
  if (state.monthKey !== null && state.monthKey !== mk) {
    money.lastMonth = state.monthKey === mk - 1 ? money.month : 0;
    money.month = 0;
    rolled = true;
  }
  if (state.yearKey !== null && state.yearKey !== yk) {
    money.lastYear = state.yearKey === yk - 1 ? money.year : 0;
    money.year = 0;
    rolled = true;
  }
  const newMonth = state.monthKey !== mk;
  return {
    state: {
      ...state,
      monthKey: mk,
      yearKey: yk,
      a: newMonth ? 0 : state.a,
      e: newMonth ? 0 : state.e,
      refundKwh: newMonth ? 0 : state.refundKwh,
      money,
    },
    rolled,
  };
};

const shares = (bats) => {
  const total = bats.reduce((s, b) => s + b.ch + b.dis, 0);
  return total > 0 ? Object.fromEntries(bats.map((b) => [b.id, (b.ch + b.dis) / total])) : {};
};

const tick = (state, snap, { nowMs, tz, config }) => {
  const q = TimeHelpers.startOfLocalBlock(nowMs, QUARTER_MIN, tz);
  const base = state || createState();
  if (base.q === null || !base.snap) {
    const { state: fresh } = rollTo({ ...base, q, snap }, q, tz);
    return {
      state: fresh, refund: 0, perBattery: {}, rolled: false,
    };
  }
  if (q <= base.q) {
    return {
      state: base, refund: 0, perBattery: {}, rolled: false,
    };
  }
  const gap = q - base.q > QUARTER_MIN * 60000;
  const vols = gap ? null : quarterVolumes(base.snap, snap);
  const { state: rolledState, rolled } = rollTo(base, base.q, tz);
  const next = { ...rolledState };
  if (vols) {
    next.a += vols.a;
    next.e += vols.e;
  }
  const kwh = config ? refundKwh(next.a, next.e, config.c) : next.refundKwh;
  const refund = config ? Math.max(0, kwh - next.refundKwh) * config.perKwh : 0;
  next.refundKwh = Math.max(next.refundKwh, kwh);
  if (refund) {
    next.money = { ...next.money, month: next.money.month + refund, year: next.money.year + refund };
  }
  next.q = q;
  next.snap = snap;
  const after = rollTo(next, q, tz);
  return {
    state: after.state,
    refund,
    perBattery: refund && vols ? shares(vols.bats) : {},
    rolled: rolled || after.rolled,
  };
};

const capValues = (money = {}) => ({
  'meter_money_this_month.tax_refund': money.month || 0,
  'meter_money_last_month.tax_refund': money.lastMonth || 0,
  'meter_money_this_year.tax_refund': money.year || 0,
  'meter_money_last_year.tax_refund': money.lastYear || 0,
});

const addMoney = (money, amount, nowMs, tz, keys) => {
  const mk = monthKey(nowMs, tz);
  const yk = yearKey(nowMs, tz);
  const out = { ...createState().money, ...(money || {}) };
  if (keys.monthKey !== null && keys.monthKey !== undefined && keys.monthKey !== mk) {
    out.lastMonth = keys.monthKey === mk - 1 ? out.month : 0;
    out.month = 0;
  }
  if (keys.yearKey !== null && keys.yearKey !== undefined && keys.yearKey !== yk) {
    out.lastYear = keys.yearKey === yk - 1 ? out.year : 0;
    out.year = 0;
  }
  out.month += amount;
  out.year += amount;
  return { money: out, monthKey: mk, yearKey: yk };
};

const planBalance = (state, nowMs, tz) => {
  if (!state || state.monthKey !== monthKey(nowMs, tz)) return { a: 0, e: 0 };
  return { a: state.a || 0, e: state.e || 0 };
};

const nextMonthIdx = (startMs, slotMin, slots, tz) => {
  const first = monthKey(startMs, tz);
  for (let t = 1; t < slots; t += 1) {
    if (monthKey(startMs + (t * slotMin * 60000), tz) !== first) return t;
  }
  return null;
};

module.exports = {
  NL_ZONE,
  DEFAULT_LOSS,
  CAPS,
  applies,
  lossOf,
  refundPerKwh,
  configOf,
  createState,
  quarterVolumes,
  refundKwh,
  tick,
  capValues,
  addMoney,
  planBalance,
  nextMonthIdx,
  monthKey,
};
