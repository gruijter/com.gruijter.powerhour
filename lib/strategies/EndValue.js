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

const HOURS = 72;
const MIN_HOURS = 24;
const WAIT_SHARE = 0.03;

const greedyCost = (entries, needKwh) => {
  let left = needKwh;
  let cost = 0;
  for (const [price, kwh] of entries) {
    const part = Math.min(left, kwh);
    cost += part * price;
    left -= part;
    if (left <= 1e-9) break;
  }
  return { cost, left: Math.max(0, left) };
};

const buysOf = (h, chargeKw) => {
  const solar = Math.min(chargeKw, Math.max(0, h.surplusW || 0) / 1000);
  return [[Math.min(h.price, h.exportPrice), solar], [h.price, chargeKw - solar]];
};

const endPrice = ({
  hours, capKwh, chargeW, dischargeW, chargeEff, dischargeEff, homeEff = () => dischargeEff, cycleCost, allowExport = true,
}) => {
  if (!Array.isArray(hours) || hours.length < MIN_HOURS) return null;
  if (!(capKwh > 0 && chargeW > 0 && dischargeW > 0 && chargeEff > 0 && dischargeEff > 0)) return null;
  const fc = cycleCost / 2;
  const list = hours.slice(0, HOURS);
  const sellsOf = (h, withExport) => {
    const homeW = Math.min(dischargeW, Math.max(0, h.deficitW || 0));
    const eff = Math.min(dischargeEff, homeEff(homeW) || dischargeEff);
    const out = [[(h.price - fc) * eff, homeW / 1000 / eff]];
    if (withExport) out.push([(h.exportPrice - fc) * dischargeEff, (dischargeW - homeW) / 1000 / dischargeEff]);
    return out.filter(([value, kwh]) => kwh > 0 && value > 0);
  };
  const dayValues = (withExport) => {
    const out = [];
    for (let from = 0; from < list.length;) {
      const { day } = list[from];
      const sells = [];
      let to = from;
      for (; to < list.length && list[to].day === day; to += 1) {
        for (const [value, kwh] of sellsOf(list[to], withExport)) sells.push([value, kwh, to]);
      }
      sells.sort((x, y) => y[0] - x[0]);
      const sold = greedyCost(sells, capKwh);
      const qty = capKwh - sold.left;
      if (qty > 1e-9) {
        let left = qty;
        let first = to;
        for (const [, kwh, idx] of sells) {
          if (left <= 1e-9) break;
          first = Math.min(first, idx);
          left -= kwh;
        }
        const buys = list.slice(0, first).flatMap((h) => buysOf(h, chargeW / 1000)).filter(([, kwh]) => kwh > 0).sort((x, y) => x[0] - y[0]);
        const filled = greedyCost(buys, qty / chargeEff);
        const refillCost = filled.left > 1e-9 ? Infinity : ((filled.cost / (qty / chargeEff)) + fc) / chargeEff;
        out.push([Math.min(sold.cost / qty, refillCost), qty, sold.cost / qty]);
      }
      from = to;
    }
    return out.sort((x, y) => y[0] - x[0]);
  };
  const spread = (withExport) => {
    const plan = { value: 0, sales: 0, kwh: 0 };
    for (const [value, qty, sellValue] of dayValues(withExport)) {
      const part = Math.min(qty, capKwh - plan.kwh);
      if (part <= 1e-9) break;
      plan.value += part * value;
      plan.sales += part * sellValue;
      plan.kwh += part;
    }
    return plan;
  };
  const home = spread(false);
  const all = allowExport ? spread(true) : home;
  const plan = home.sales > all.sales + 1e-9 ? home : all;
  const best = plan.kwh > 1e-9 ? Math.max(0, plan.value / plan.kwh) : 0;
  return Math.round((((best * (1 - WAIT_SHARE)) + fc) / dischargeEff) * 10000) / 10000;
};

module.exports = { HOURS, endPrice };
