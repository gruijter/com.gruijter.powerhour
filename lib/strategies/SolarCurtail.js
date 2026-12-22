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

const FuseGuard = require('./FuseGuard');

const HEADROOM_W = 200;
const FUSE_ENGAGE_MS = 10 * 1000;
const PRICE_ENGAGE_MS = 60 * 1000;
const RELEASE_MS = 2 * 60 * 1000;
const SWITCH_MIN_MS = 5 * 60 * 1000;
const UP_MIN_W = 100;

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

const rule = ({
  importPrice, exportPrice, fuseLimitW, headroomW, maxExportW,
}) => {
  if (num(importPrice) !== null && importPrice < 0) return { zero: true, allowedW: 0, reason: 'import' };
  const fuseW = num(fuseLimitW) > 0 ? fuseLimitW - FuseGuard.CONTROL_RESERVE_W : null;
  let allowedW = Infinity;
  let reason = null;
  if (num(exportPrice) !== null && exportPrice < 0) {
    allowedW = num(headroomW) !== null && headroomW >= 0 ? headroomW : HEADROOM_W;
    reason = 'export';
  }
  let hardW = fuseW;
  let hardReason = 'fuse';
  if (num(maxExportW) !== null && maxExportW >= 0 && (hardW === null || maxExportW < hardW)) {
    hardW = maxExportW;
    hardReason = 'limit';
  }
  if (hardW !== null && hardW < allowedW) {
    allowedW = hardW;
    reason = hardReason;
  }
  return {
    zero: false, allowedW, reason, fuseW: hardW, hardReason,
  };
};

const shareOf = (solarW, totalSolarW) => (totalSolarW > 0 ? Math.min(1, Math.max(0, solarW) / totalSolarW) : 1);

const targetW = (r, { solarW, totalSolarW, gridW }) => {
  if (r.zero) return { targetW: 0, excessW: Infinity };
  const excessW = -gridW - r.allowedW;
  if (!Number.isFinite(excessW)) return { targetW: Infinity, excessW };
  return { targetW: Math.max(0, solarW) - (excessW * shareOf(solarW, totalSolarW)), excessW };
};

const decidePower = (input, st) => {
  const {
    now, solarW, totalSolarW, gridW, maxW,
  } = input;
  const r = rule(input);
  const t = targetW(r, { solarW, totalSolarW, gridW });
  const target = Math.min(maxW, Math.max(0, t.targetW));
  if (!st.active) {
    if (!(r.zero || t.excessW > 0)) {
      st.since = null;
      return { limitW: null };
    }
    const fuseOver = r.fuseW !== null && Math.max(0, -gridW) > r.fuseW;
    let delay = fuseOver ? FUSE_ENGAGE_MS : PRICE_ENGAGE_MS;
    if (r.zero) delay = 0;
    if (!st.since) st.since = now;
    if (now - st.since < delay) return { limitW: null };
    Object.assign(st, {
      active: true, since: null, freeSince: null, limitW: Math.round(target), reason: r.reason,
    });
    return { limitW: st.limitW, started: true };
  }
  const next = target <= st.limitW ? target : Math.min(target, st.limitW + Math.max(UP_MIN_W, (target - st.limitW) / 2));
  if (r.reason) st.reason = r.reason;
  if (target >= maxW) {
    if (!st.freeSince) st.freeSince = now;
    if (now - st.freeSince >= RELEASE_MS) {
      Object.assign(st, {
        active: false, since: null, freeSince: null, limitW: null, reason: null,
      });
      return { limitW: null, released: true };
    }
  } else st.freeSince = null;
  st.limitW = Math.round(Math.min(maxW, next));
  return { limitW: st.limitW };
};

const decideSwitch = (input, st) => {
  const {
    now, solarW, totalSolarW, gridW, potentialW, importPrice, exportPrice,
  } = input;
  const r = rule(input);
  const share = shareOf(solarW, totalSolarW);
  const dwellOk = !st.switchTm || now - st.switchTm >= SWITCH_MIN_MS;
  const set = (on) => {
    const changed = !!st.active === on;
    Object.assign(st, {
      active: !on, since: null, switchTm: changed ? now : st.switchTm, reason: on ? null : r.reason,
    });
    return { on, started: changed && !on, released: changed && on };
  };
  if (!st.active) {
    if (r.zero) return set(false);
    const exportW = Math.max(0, -gridW);
    const fuseOver = r.fuseW !== null && exportW > r.fuseW;
    const selfW = Math.max(0, solarW - (exportW * share));
    const exportCosts = num(exportPrice) !== null && exportPrice < 0
      && exportW * share * -exportPrice > selfW * Math.max(0, num(importPrice) || 0);
    if (!fuseOver && !exportCosts) {
      st.since = null;
      return { on: true };
    }
    const delay = fuseOver ? FUSE_ENGAGE_MS : PRICE_ENGAGE_MS;
    if (!st.since) st.since = now;
    if (now - st.since < delay || (!fuseOver && !dwellOk)) return { on: true };
    r.reason = fuseOver ? r.hardReason : 'export';
    return set(false);
  }
  if (r.zero || !dwellOk) return { on: false };
  const p = Math.max(0, num(potentialW) || 0);
  const exportW = Math.max(0, p - Math.max(0, gridW));
  const fuseLimit = r.fuseW !== null ? r.fuseW : Infinity;
  const priceOk = num(exportPrice) === null || exportPrice >= 0
    || exportW * -exportPrice <= (p - exportW) * Math.max(0, num(importPrice) || 0);
  if (exportW <= fuseLimit && priceOk) return set(true);
  return { on: false };
};

const writeStepW = (maxW) => Math.max(50, Math.round((maxW || 0) * 0.02));

const shouldWrite = (limitW, lastW, maxW) => {
  if (lastW === null || lastW === undefined) return true;
  if (limitW === lastW) return false;
  if (limitW === 0 || limitW >= maxW) return true;
  return Math.abs(limitW - lastW) >= writeStepW(maxW);
};

module.exports = {
  HEADROOM_W,
  FUSE_ENGAGE_MS,
  PRICE_ENGAGE_MS,
  RELEASE_MS,
  SWITCH_MIN_MS,
  rule,
  decidePower,
  decideSwitch,
  shouldWrite,
};
