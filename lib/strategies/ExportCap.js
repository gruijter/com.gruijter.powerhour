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

const SETTLE_MS = 20 * 1000;
const SURPLUS_MS = 30 * 1000;
const DEADBAND_W = 20;
const WORSE_W = 200;
const MORE_FACTOR = 1.2;

const step = (state, {
  now, roomW, dischargeW = 0, chargeW = 0,
}) => {
  const st = state || {};
  const freeW = roomW - chargeW;
  const settled = !st.changedTm || now - st.changedTm >= SETTLE_MS;
  const worse = typeof st.roomW === 'number' && freeW < st.roomW - WORSE_W;
  let allowedW = dischargeW;
  if (freeW < -DEADBAND_W && (settled || st.dir === 'up' || worse)) {
    const byW = settled || st.dir === 'up' ? -freeW : st.roomW - freeW;
    allowedW = Math.max(0, dischargeW - byW);
  } else if (freeW > DEADBAND_W && settled) allowedW = dischargeW + freeW;
  const idleOver = dischargeW <= 0 && freeW < -DEADBAND_W;
  const surplusTm = idleOver ? (st.surplusTm || now) : null;
  return {
    ...st, allowedW, surplusTm, surplus: surplusTm !== null && now - surplusTm >= SURPLUS_MS, freeW,
  };
};

const allocate = (allowedW, batteries) => {
  const list = [...batteries].sort((a, b) => (b.nowW - a.nowW) || (b.maxW - a.maxW));
  const running = list.filter((b) => b.nowW > 0).length;
  for (let n = list.length; n > 0; n -= 1) {
    const used = list.slice(0, n);
    const totalMaxW = used.reduce((a, b) => a + b.maxW, 0);
    const factor = n > Math.max(1, running) ? MORE_FACTOR : 1;
    const shares = used.map((b) => (totalMaxW > 0 ? Math.min(b.maxW, (allowedW * b.maxW) / totalMaxW) : 0));
    if (shares.every((w, i) => w > 0 && w >= used[i].minW * factor)) return new Map(used.map((b, i) => [b.id, shares[i]]));
  }
  return new Map();
};

const commit = (state, { now, beforeW, afterW }) => {
  const changed = Math.abs(afterW - beforeW) >= DEADBAND_W;
  return {
    ...state,
    changedTm: changed ? now : state.changedTm,
    dir: changed ? (afterW > beforeW && 'up') || 'down' : state.dir,
    roomW: changed ? state.freeW : Math.min(state.freeW, state.roomW ?? state.freeW),
  };
};

module.exports = {
  SETTLE_MS,
  SURPLUS_MS,
  step,
  allocate,
  commit,
};
