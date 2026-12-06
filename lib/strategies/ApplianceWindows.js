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

const TimeHelpers = require('../helpers/TimeHelpers');

const HOUR_MS = 60 * 60 * 1000;
const MAX_WINDOWS = 6;

const parse = (text) => {
  const str = String(text ?? '').trim();
  if (!str) return [];
  const parts = str.split(/[;,]/).map((p) => p.trim()).filter(Boolean);
  if (parts.length > MAX_WINDOWS) return null;
  const out = [];
  for (const part of parts) {
    const m = /^(\S+)\s*[-–]\s*(\S+)$/.exec(part);
    if (!m) return null;
    const fromH = TimeHelpers.parseClock(m[1]);
    const toH = TimeHelpers.parseClock(m[2]);
    if (fromH === null || toH === null || fromH >= 24 || fromH === toH) return null;
    out.push({ fromH, toH });
  }
  return out;
};

const format = (windows) => (windows || [])
  .map(({ fromH, toH }) => `${TimeHelpers.formatClock(fromH)}-${TimeHelpers.formatClock(toH)}`).join(', ');

const parseTimes = (text) => {
  const parts = String(text ?? '').split(/[;,\s]+/).map((p) => p.trim()).filter(Boolean);
  if (parts.length > MAX_WINDOWS) return null;
  const hours = parts.map((p) => TimeHelpers.parseClock(p));
  if (hours.some((h) => h === null || h >= 24)) return null;
  return [...new Set(hours)].sort((a, b) => a - b);
};

const formatTimes = (hours) => (hours || []).map((h) => TimeHelpers.formatClock(h)).join(', ');

const nextTime = (hours, fromMs, timezone = 'UTC') => {
  if (!hours || !hours.length) return null;
  const midnight = (ms) => TimeHelpers.getLocalMidnightUTC(new Date(ms), timezone);
  const first = midnight(fromMs);
  const days = [first, midnight(first.getTime() + 26 * HOUR_MS), midnight(first.getTime() + 50 * HOUR_MS)];
  const at = days.flatMap((day) => hours.map((h) => TimeHelpers.localTimeToUTC(day, TimeHelpers.formatClock(h), timezone).getTime()))
    .find((ms) => ms >= fromMs);
  return at === undefined ? null : at;
};

const MIN_WINDOW_MS = 15 * 60000;

const readyOccurrences = (hours, planH, runMs, fromMs, toMs, timezone = 'UTC') => {
  if (!hours || !hours.length) return [];
  const midnight = (ms) => TimeHelpers.getLocalMidnightUTC(new Date(ms), timezone);
  const out = [];
  let prevTo = -Infinity;
  for (let day = midnight(fromMs - 50 * HOUR_MS); day.getTime() < toMs + 26 * HOUR_MS; day = midnight(day.getTime() + 26 * HOUR_MS)) {
    const local = TimeHelpers.toLocalDate(new Date(day.getTime() + 12 * HOUR_MS), timezone);
    const date = `${local.getFullYear()}-${String(local.getMonth() + 1).padStart(2, '0')}-${String(local.getDate()).padStart(2, '0')}`;
    for (const [i, h] of hours.entries()) {
      const readyMs = TimeHelpers.localTimeToUTC(day, TimeHelpers.formatClock(h), timezone).getTime();
      const end = readyMs - runMs;
      const start = Math.max(Math.min(readyMs - planH * HOUR_MS, end - MIN_WINDOW_MS), prevTo);
      prevTo = Math.max(prevTo, end);
      if (end > start && end > fromMs && start < toMs) {
        out.push({
          key: `${date}#r${i}`, date, fromMs: start, toMs: end, readyMs,
        });
      }
    }
  }
  return out;
};

module.exports = {
  parse,
  parseTimes,
  formatTimes,
  nextTime,
  format,
  readyOccurrences,
};
