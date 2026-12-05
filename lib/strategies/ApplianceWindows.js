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
const GAP_H = 3;
const MIN_WIDTH_H = 3;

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

const occurrences = (windows, fromMs, toMs, timezone = 'UTC') => {
  if (!windows || !windows.length) return [];
  const midnight = (ms) => TimeHelpers.getLocalMidnightUTC(new Date(ms), timezone);
  const nextDay = (day) => midnight(day.getTime() + 26 * HOUR_MS);
  const at = (day, h) => (h >= 24 ? nextDay(day).getTime()
    : TimeHelpers.localTimeToUTC(day, TimeHelpers.formatClock(h), timezone).getTime());
  const out = [];
  for (let day = midnight(midnight(fromMs).getTime() - 2 * HOUR_MS); day.getTime() < toMs; day = nextDay(day)) {
    const local = TimeHelpers.toLocalDate(new Date(day.getTime() + 12 * HOUR_MS), timezone);
    const date = `${local.getFullYear()}-${String(local.getMonth() + 1).padStart(2, '0')}-${String(local.getDate()).padStart(2, '0')}`;
    windows.forEach(({ fromH, toH }, i) => {
      const start = at(day, fromH);
      let end = at(day, toH);
      if (end <= start) end = at(nextDay(day), toH);
      if (end > fromMs && start < toMs) {
        out.push({
          key: `${date}#${i}`, date, fromMs: start, toMs: end,
        });
      }
    });
  }
  return out.sort((a, b) => a.fromMs - b.fromMs);
};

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

const propose = (runs, timezone = 'UTC') => {
  const hours = (runs || []).filter((r) => !r.deadline).map((r) => {
    const local = TimeHelpers.toLocalDate(new Date(r.start), timezone);
    return local.getHours() + local.getMinutes() / 60;
  }).sort((a, b) => a - b);
  if (hours.length < 3) return '';
  const clusters = [[hours[0]]];
  for (let i = 1; i < hours.length; i += 1) {
    if (hours[i] - hours[i - 1] >= GAP_H) clusters.push([]);
    clusters[clusters.length - 1].push(hours[i]);
  }
  const kept = clusters.length === 1 ? clusters
    : clusters.filter((c) => c.length >= 2).sort((a, b) => b.length - a.length).slice(0, 2).sort((a, b) => a[0] - b[0]);
  const windows = kept.map((c) => {
    let fromH = Math.floor(c[0]);
    let toH = Math.min(24, Math.ceil(c[c.length - 1]) + 1);
    if (toH - fromH < MIN_WIDTH_H) {
      toH = Math.min(24, fromH + MIN_WIDTH_H);
      fromH = Math.max(0, toH - MIN_WIDTH_H);
    }
    return { fromH, toH };
  });
  for (let i = 1; i < windows.length; i += 1) {
    if (windows[i].fromH < windows[i - 1].toH) windows[i].fromH = windows[i - 1].toH;
  }
  return format(windows.filter((w) => w.toH > w.fromH));
};

module.exports = {
  parse,
  parseTimes,
  formatTimes,
  nextTime,
  format,
  occurrences,
  propose,
};
