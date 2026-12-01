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

const BudgetSetup = require('./BudgetSetup');
const TimeHelpers = require('./TimeHelpers');

const STORE_KEY = 'pendingSetup';
const MAX_WAIT_MS = 6 * 60 * 60 * 1000;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

const parseDate = (from) => {
  const m = DATE_RE.exec(String(from || '').trim());
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const probe = new Date(Date.UTC(y, mo - 1, d));
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d) return null;
  return { y, mo, d };
};

const pad = (n) => String(n).padStart(2, '0');

const wallMs = (ms, timeZone) => {
  const l = TimeHelpers.toLocalDate(new Date(ms), timeZone);
  return Date.UTC(l.getFullYear(), l.getMonth(), l.getDate(), l.getHours(), l.getMinutes(), l.getSeconds());
};

const startMs = (from, timeZone) => {
  const p = parseDate(from);
  if (!p) return NaN;
  const target = Date.UTC(p.y, p.mo - 1, p.d);
  let t = target;
  for (let i = 0; i < 3; i += 1) t += target - wallMs(t, timeZone);
  return t;
};

const localDate = (ms, timeZone) => {
  const l = TimeHelpers.toLocalDate(new Date(ms), timeZone);
  return `${l.getFullYear()}-${pad(l.getMonth() + 1)}-${pad(l.getDate())}`;
};

const addDays = (from, days) => {
  const p = parseDate(from);
  const d = new Date(Date.UTC(p.y, p.mo - 1, p.d + days));
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
};

const timeZoneOf = (device) => device.timeZone || device.homey.clock.getTimezone();

const get = (device) => {
  const p = device.getStoreValue(STORE_KEY);
  if (!p || !parseDate(p.from) || !p.settings || typeof p.settings !== 'object' || !Object.keys(p.settings).length) return null;
  return p;
};

const fromMs = (device, pending = get(device)) => (pending ? startMs(pending.from, timeZoneOf(device)) : NaN);

const isDue = (device, now = Date.now()) => {
  const ms = fromMs(device);
  return Number.isFinite(ms) && now >= ms;
};

const planned = (device) => {
  const pending = get(device);
  return pending ? { ...device.getSettings(), ...pending.settings } : device.getSettings();
};

const dateText = (homey, from) => {
  const p = parseDate(from);
  return p ? `${BudgetSetup.dateText(homey, `${pad(p.d)}${pad(p.mo)}`)} ${p.y}` : '';
};

const firstDate = (device, now = Date.now()) => addDays(localDate(now, timeZoneOf(device)), 1);

const defaultDate = (device, now = Date.now()) => {
  const pending = get(device);
  if (pending) return pending.from;
  const today = parseDate(localDate(now, timeZoneOf(device)));
  const next = new Date(Date.UTC(today.y, today.mo, 1));
  return `${next.getUTCFullYear()}-${pad(next.getUTCMonth() + 1)}-01`;
};

const checkDate = (device, from, now = Date.now()) => {
  if (!parseDate(from) || from < firstDate(device, now)) throw Error(device.homey.__('repair.plan_date_error'));
  return from;
};

const afterChange = async (device) => {
  await require('./SettingsView').update(device).catch((err) => device.error(err)); // eslint-disable-line global-require
  if (typeof device.onPendingSetupChanged === 'function') await device.onPendingSetupChanged().catch((err) => device.error(err));
  watch(device); // eslint-disable-line no-use-before-define
};

const currentOf = (device) => {
  let defs = {};
  try {
    defs = require('./PairSetup').settingDefs(device.driver); // eslint-disable-line global-require
  } catch {
    defs = {};
  }
  const defaults = Object.fromEntries(Object.entries(defs).filter(([, def]) => def && def.value !== undefined).map(([id, def]) => [id, def.value]));
  return { ...defaults, ...device.getSettings() };
};

const save = async (device, from, settings) => {
  const old = get(device);
  const current = currentOf(device);
  const merged = { ...(old ? old.settings : {}), ...settings };
  const changes = Object.fromEntries(Object.entries(merged).filter(([id, value]) => value !== undefined && value !== current[id]));
  if (!Object.keys(changes).length) {
    await cancel(device); // eslint-disable-line no-use-before-define
    return null;
  }
  const pending = { from, settings: changes };
  await device.setStoreValue(STORE_KEY, pending);
  device.log('Planned change from', from, changes);
  await afterChange(device);
  return pending;
};

const cancel = async (device) => {
  if (device.getStoreValue(STORE_KEY) === null || device.getStoreValue(STORE_KEY) === undefined) return;
  await device.unsetStoreValue(STORE_KEY);
  device.log('Planned change cancelled');
  await afterChange(device);
};

const notify = async (device, key, tokens = {}) => {
  const excerpt = device.homey.__(key, { name: device.getName(), ...tokens });
  await device.homey.notifications.createNotification({ excerpt }).catch((err) => device.error(err));
};

const applyIfDue = async (device) => {
  if (device.applyingPending || !isDue(device)) return false;
  const pending = get(device);
  device.applyingPending = true;
  let applied = false;
  try {
    await device.unsetStoreValue(STORE_KEY);
    device.log('Applying planned change from', pending.from, pending.settings);
    await device.applyPendingSetup(pending.settings);
    applied = true;
    await notify(device, 'repair.plan_applied');
  } catch (err) {
    device.error(err);
    await notify(device, 'repair.plan_failed', { error: err.message || String(err) });
  } finally {
    device.applyingPending = false;
  }
  return applied;
};

const stop = (device) => {
  if (device.pendingSetupTimer) device.homey.clearTimeout(device.pendingSetupTimer);
  device.pendingSetupTimer = null;
};

const watch = (device, graceMs = device.pendingSetupGraceMs || 0) => {
  stop(device);
  const ms = fromMs(device);
  if (!Number.isFinite(ms) || device.isDestroyed) return;
  const wait = Math.max(1000, Math.min(ms + graceMs - Date.now(), MAX_WAIT_MS));
  device.pendingSetupTimer = device.homey.setTimeout(() => {
    device.pendingSetupTimer = null;
    if (device.isDestroyed) return;
    if (Date.now() >= ms + graceMs) applyIfDue(device).catch((err) => device.error(err));
    else watch(device, graceMs);
  }, wait);
};

module.exports = {
  STORE_KEY,
  parseDate,
  startMs,
  get,
  fromMs,
  isDue,
  planned,
  dateText,
  firstDate,
  defaultDate,
  checkDate,
  save,
  cancel,
  applyIfDue,
  watch,
  stop,
};
