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

const sellsOf = (h, dischargeKw) => {
  const home = Math.min(dischargeKw, Math.max(0, h.deficitW || 0) / 1000);
  return [[Math.max(h.price, h.exportPrice), home], [h.exportPrice, dischargeKw - home]];
};

const endPrice = ({
  hours, capKwh, chargeW, dischargeW, chargeEff, dischargeEff, cycleCost,
}) => {
  if (!Array.isArray(hours) || hours.length < MIN_HOURS) return null;
  if (!(capKwh > 0 && chargeW > 0 && dischargeW > 0 && chargeEff > 0 && dischargeEff > 0)) return null;
  const fc = cycleCost / 2;
  const list = hours.slice(0, HOURS);
  let best = 0;
  for (let from = 0; from < list.length;) {
    const { day } = list[from];
    const sells = [];
    let to = from;
    for (; to < list.length && list[to].day === day; to += 1) {
      for (const [price, kwh] of sellsOf(list[to], dischargeW / 1000)) {
        if (kwh > 0 && price > 0) sells.push([price, kwh, to]);
      }
    }
    sells.sort((a, b) => b[0] - a[0]);
    const drain = capKwh * dischargeEff;
    const sold = greedyCost(sells, drain);
    let left = drain;
    let first = to;
    for (const [, kwh, idx] of sells) {
      if (left <= 1e-9) break;
      first = Math.min(first, idx);
      left -= kwh;
    }
    const buys = list.slice(0, first).flatMap((h) => buysOf(h, chargeW / 1000)).filter(([, kwh]) => kwh > 0).sort((a, b) => a[0] - b[0]);
    const filled = greedyCost(buys, capKwh / chargeEff);
    const sellValue = ((sold.cost / drain) - fc) * dischargeEff;
    const refillCost = filled.left > 1e-9 ? Infinity : ((filled.cost / (capKwh / chargeEff)) + fc) / chargeEff;
    best = Math.max(best, Math.min(sellValue, refillCost));
    from = to;
  }
  return Math.round(((best + fc) / dischargeEff) * 10000) / 10000;
};

module.exports = { HOURS, endPrice };
