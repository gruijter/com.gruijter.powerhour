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

const MERGE_MS = 10 * 1000;
const MAX_DT_MS = 60 * 1000;
const MAX_EVENTS = 50;
const SUMMARY_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

const createState = ({ events = [], dayEndMs = null, daySeconds = 0 } = {}) => ({
  open: null,
  events: Array.isArray(events) ? events.slice(-MAX_EVENTS) : [],
  dayEndMs,
  dayMs: (Number(daySeconds) || 0) * 1000,
  lastTm: null,
  lastOver: false,
});

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : null);
const pick = (fn) => (a, b) => {
  if (a === null) return b;
  if (b === null) return a;
  return fn(a, b);
};
const lowest = pick(Math.min);
const highest = pick(Math.max);

const closeOpen = (state) => {
  const o = state.open;
  state.open = null;
  if (!o) return null;
  const event = {
    start: o.start,
    durS: Math.max(1, Math.round(o.overMs / 1000)),
    kind: o.kind,
    phase: o.phase || null,
    peakW: o.peakW,
    limitW: o.limitW,
    batFromW: o.batFromW,
    batToW: o.batToW,
    evFromW: o.evFromW,
    evToW: o.evToW,
    action: o.action || null,
  };
  state.events.push(event);
  if (state.events.length > MAX_EVENTS) state.events.splice(0, state.events.length - MAX_EVENTS);
  return event;
};

const step = (state, {
  now, over, kind = 'import', phase = null, totalW, limitW, batteryW = null, evW = null,
}) => {
  const dt = typeof state.lastTm === 'number' ? Math.max(0, Math.min(MAX_DT_MS, now - state.lastTm)) : 0;
  if (state.lastOver && dt) {
    state.dayMs += dt;
    if (state.open) state.open.overMs += dt;
  }
  state.lastTm = now;
  state.lastOver = !!over;
  const bat = num(batteryW);
  const ev = num(evW);
  let closed = null;
  if (over) {
    if (state.open && state.open.kind !== kind) closed = closeOpen(state);
    if (!state.open) {
      state.open = {
        start: now, lastOverTm: now, overMs: 0, kind, phase, peakW: num(totalW), limitW: num(limitW), batFromW: bat, batToW: bat, evFromW: ev, evToW: ev, action: null,
      };
    } else {
      const o = state.open;
      o.lastOverTm = now;
      if (num(totalW) > o.peakW) {
        o.peakW = num(totalW);
        o.phase = phase || o.phase;
      }
    }
  } else if (state.open && now - state.open.lastOverTm > MERGE_MS) {
    closed = closeOpen(state);
  }
  if (state.open) {
    const o = state.open;
    const toward = o.kind === 'import' ? lowest : highest;
    o.batToW = toward(o.batToW, bat);
    o.evToW = toward(o.evToW, ev);
  }
  return closed;
};

const markAction = (state, action) => {
  if (!state.open) return;
  if (action === 'nothing_to_cut' && state.open.action && state.open.action !== action) return;
  state.open.action = action;
};

const rollDay = (state, now, nextDayEndMs) => {
  if (typeof state.dayEndMs === 'number' && now < state.dayEndMs) return false;
  const reset = typeof state.dayEndMs === 'number';
  state.dayEndMs = typeof nextDayEndMs === 'function' ? nextDayEndMs() : nextDayEndMs;
  if (reset) state.dayMs = 0;
  return reset;
};

const daySeconds = (state) => Math.round(state.dayMs / 1000);

const summary = (state, now) => {
  const recent = state.events.filter((e) => now - e.start <= SUMMARY_DAYS * DAY_MS);
  const longest = recent.reduce((a, e) => (!a || e.durS > a.durS ? e : a), null);
  return {
    last: state.events.length ? state.events[state.events.length - 1] : null, count: recent.length, longest, days: SUMMARY_DAYS,
  };
};

const persisted = (state) => ({ events: state.events, dayEndMs: state.dayEndMs, daySeconds: daySeconds(state) });

module.exports = {
  createState,
  step,
  markAction,
  rollDay,
  daySeconds,
  summary,
  persisted,
  closeOpen,
  MERGE_MS,
  MAX_EVENTS,
};
