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
    ids: ['remote_control_start_allowed', 'measure_applianceState', 'remote_control_enabled', 'lg_remote_control_enabled',
      'samsung_dishwasher_remote_controller_enabled', 'samsung_washer_remote_controller_enabled', 'samsung_dryer_remote_controller_enabled', 'remote_enable'],
    guessed: ['remote_start_allowed', 'remote_control_active', 'measure_remoteControl', 'remote_control', 'appliance_state'],
    kind: 'state',
  },
  remote: {
    ids: ['measure_remoteControl'],
    kind: 'state',
  },
  running: {
    ids: ['measure_applianceState', 'bshc_string.progress', 'display_status', 'washer_job_state', 'dishwasher_job_state',
      'lg_dish_washer_current_state', 'lg_dryer_current_state', 'lg_washtower_washer_current_state',
      'samsung_washer_current_job_state', 'samsung_dryer_current_job_state', 'samsung_dishwasher_current_job_state',
      'washer_status', 'dryer_status', 'dishwasher_status', 'operational_state', 'operational_state.v1', 'device_status', 'status'],
    guessed: ['appliance_state', 'operation_state', 'program_progress'],
    kind: 'state',
  },
  timeLeft: {
    ids: ['measure_timeToEnd', 'bshc_string.remaining_time', 'display_time_remaining', 'measure_remaining_time', 'lg_remain_time',
      'program_remaining_time', 'remaining_time', 'measure_washer_left_time'],
    guessed: ['remaining_time', 'time_to_end', 'program_remaining_time'],
    kind: 'state',
  },
  start: {
    ids: ['laundry_execute_command', 'command_start', 'vzug_turn_on', 'remote_start', 'xiaomi_washer_start'],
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

const RUNNING_VALUES = ['RUNNING', 'RUN', 'ACTIVE', 'IN_PROGRESS', 'IN_USE', 'WASH', 'WASHING', 'PRE_WASH', 'PREWASH', 'PREWASHING',
  'RINSE', 'RINSING', 'SPIN', 'SPINNING', 'DRY', 'DRYING', 'COOLING', 'AIRWASH', 'AIWASH', 'AIRINSE', 'AISPIN', 'WEIGHTSENSING'];

const isRunningValue = (value) => {
  if (typeof value === 'boolean') return value;
  if (value === null || value === undefined || value === '') return false;
  const pct = /^(\d+(?:\.\d+)?)\s*%$/.exec(String(value).trim());
  if (pct) return Number(pct[1]) > 0 && Number(pct[1]) < 100;
  return RUNNING_VALUES.includes(norm(value));
};

const PAUSE_VALUES = ['PAUSE', 'PAUSED', 'PAUSING', 'INTERRUPTED', 'SUSPENDED'];

const isEndValue = (value) => {
  if (value === null || value === undefined || value === '' || isRunningValue(value)) return false;
  return !PAUSE_VALUES.includes(norm(value));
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

const NO_LAUNDRY_WORDS = ['ROBOT', 'OVEN', 'COFFEE', 'HOOD', 'COOKTOP', 'FRIDGE', 'FREEZER', 'REFRIGERATOR', 'VACUUM',
  'PURIFIER', 'MICROWAVE', 'WINE', 'HUMIDIFIER'];
const OTHER_WORDS = [...NO_LAUNDRY_WORDS, 'AIR', 'HOB', 'CLEANER', 'DRAWER', 'HEAT'];

const nameType = (driverName) => {
  if (driverName.includes('DISH')) return 'dishwasher';
  const wash = /WASH|LAUNDRY|COMBI|COMBO/.test(driverName);
  const dry = /DRY|TUMBLE/.test(driverName);
  if (wash && dry) return 'washer_and_dryer';
  if (dry) return 'dryer';
  if (driverName.includes('LAUNDRY') || driverName.includes('COMBI') || driverName.includes('COMBO')) return 'washer_and_dryer';
  if (wash) return 'washer';
  return null;
};

const applianceType = (device) => {
  const cls = device && device.class;
  const driverName = norm(String((device && device.driverId) || '').split(':').pop());
  if (NO_LAUNDRY_WORDS.some((w) => driverName.includes(w))) return null;
  const named = nameType(driverName);
  if (named) return named === 'dishwasher' || !SMART_CLASSES.includes(cls) || cls === 'dishwasher' ? named : cls;
  if (OTHER_WORDS.some((w) => driverName.includes(w))) return null;
  return SMART_CLASSES.includes(cls) ? cls : null;
};

const typical = (device) => TYPICAL[applianceType(device) || 'other'];

const isSmartAppliance = (device) => {
  if (!device) return false;
  if (!applianceType(device)) return false;
  const group = resolveApplianceCaps(device);
  return !!(group.ready || group.start);
};

const applianceCapRows = (device, chosen, label) => EvCarCaps.roleRows(device, APPLIANCE_CAPS, CHOOSABLE,
  resolveApplianceCaps(device), chosen, 'smart_', label);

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
  isEndValue,
  minutesOf,
  readyOf,
  startValue,
  resolveApplianceCaps,
  isSmartAppliance,
  applianceCapRows,
  plugScore,
};
