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

const EvCarCaps = require('./EvCarCaps');

const APPLIANCE_CAPS = {
  ready: {
    ids: ['remote_control_start_allowed', 'measure_applianceState'],
    guessed: ['remote_start_allowed', 'remote_control_active', 'measure_remoteControl', 'remote_control', 'appliance_state'],
    kind: 'state',
  },
  remote: {
    ids: ['measure_remoteControl'],
    kind: 'state',
  },
  running: {
    ids: ['measure_applianceState', 'bshc_string.progress'],
    guessed: ['appliance_state', 'operation_state', 'program_progress'],
    kind: 'state',
  },
  timeLeft: {
    ids: ['measure_timeToEnd', 'bshc_string.remaining_time'],
    guessed: ['remaining_time', 'time_to_end', 'program_remaining_time'],
    kind: 'state',
  },
  start: {
    ids: ['laundry_execute_command'],
    guessed: ['execute_command', 'remote_start', 'start_program'],
    kind: 'command',
    setable: 'strict',
  },
};

const CHOOSABLE = ['ready', 'remote', 'running', 'timeLeft', 'start'];

const SMART_CLASSES = ['dishwasher', 'washer', 'dryer', 'washer_and_dryer'];

const TYPICAL = {
  dishwasher: { minKwh: 0.3, maxKwh: 2.5, maxW: 2500 },
  washer: { minKwh: 0.1, maxKwh: 2.5, maxW: 2500 },
  dryer: { minKwh: 0.3, maxKwh: 5, maxW: 3000 },
  washer_and_dryer: { minKwh: 0.1, maxKwh: 6, maxW: 3000 },
  other: { minKwh: 0.05, maxKwh: 6, maxW: 3500 },
};

const norm = (v) => String(v === null || v === undefined ? '' : v).trim().toUpperCase().replace(/[\s-]+/g, '_');

const READY_VALUES = ['READY_TO_START', 'READY', 'ENABLED', 'ALLOWED', 'NOT_SAFETY_RELEVANT_ENABLED', 'ON', 'TRUE'];

const isReadyValue = (value) => {
  if (typeof value === 'boolean') return value;
  if (value === null || value === undefined) return null;
  return READY_VALUES.includes(norm(value));
};

const isRunningValue = (value) => {
  if (typeof value === 'boolean') return value;
  if (value === null || value === undefined || value === '') return false;
  const pct = /^(\d+(?:\.\d+)?)\s*%$/.exec(String(value).trim());
  if (pct) return Number(pct[1]) > 0 && Number(pct[1]) < 100;
  return ['RUNNING', 'RUN', 'ACTIVE', 'IN_PROGRESS'].includes(norm(value));
};

const minutesOf = (value) => {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : null;
  const m = /^(\d+):(\d{2})$/.exec(String(value === null || value === undefined ? '' : value).trim());
  if (m) return Number(m[1]) + Number(m[2]) / 60 || null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
};

const readyOf = (values, group) => {
  const ready = isReadyValue(values.ready);
  if (ready === null || !group.remote) return ready;
  return ready && isReadyValue(values.remote) === true;
};

const startValue = (capObj) => {
  if (!capObj) return null;
  if (capObj.type === 'boolean') return true;
  const values = (capObj.values || []).map((v) => v.id);
  return values.find((id) => norm(id) === 'START') || null;
};

const resolveApplianceCaps = (device, selected = {}) => {
  const group = EvCarCaps.resolveRoles(device, APPLIANCE_CAPS, selected);
  const capsObj = (device && device.capabilitiesObj) || {};
  if (group.start && startValue(capsObj[group.start]) === null) delete group.start;
  return group;
};

const isSmartAppliance = (device) => {
  if (!device) return false;
  const group = resolveApplianceCaps(device);
  return !!(group.ready || group.start);
};

const applianceCapRows = (device, chosen, label) => EvCarCaps.roleRows(device, APPLIANCE_CAPS, CHOOSABLE,
  resolveApplianceCaps(device), chosen, 'smart_', label);

const applianceType = (device) => {
  const cls = device && device.class;
  if (SMART_CLASSES.includes(cls)) return cls;
  const id = String((device && device.driverId) || '').toLowerCase();
  if (id.includes('dishwasher')) return 'dishwasher';
  if (id.includes('washer') && id.includes('dryer')) return 'washer_and_dryer';
  if (id.includes('dryer')) return 'dryer';
  if (id.includes('washer')) return 'washer';
  return 'other';
};

const typical = (device) => TYPICAL[applianceType(device)];

const words = (name) => norm(name).split(/[^A-Z0-9]+/).filter((w) => w.length >= 3 && !/^ZZ/.test(w));

const plugScore = (appliance, plug) => {
  const a = words(appliance.name);
  const shared = words(plug.name).filter((w) => a.some((x) => x.includes(w) || w.includes(x))).length;
  return (shared ? 2 : 0) + (appliance.zone && appliance.zone === plug.zone ? 1 : 0);
};

module.exports = {
  APPLIANCE_CAPS,
  CHOOSABLE,
  TYPICAL,
  applianceType,
  typical,
  SMART_CLASSES,
  norm,
  isReadyValue,
  isRunningValue,
  minutesOf,
  readyOf,
  startValue,
  resolveApplianceCaps,
  isSmartAppliance,
  applianceCapRows,
  plugScore,
};
