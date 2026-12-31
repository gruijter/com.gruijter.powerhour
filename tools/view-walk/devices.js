'use strict';

const cap = (value, units, title, extra = {}) => ({
  type: 'number', value, units, title, ...extra,
});

module.exports = {
  p1: {
    id: 'dev-p1',
    name: 'P1 meter',
    class: 'sensor',
    driverId: 'homey:app:com.homewizard:energy',
    energyObj: { cumulative: true, cumulativeImportedCapability: 'meter_power.consumed', cumulativeExportedCapability: 'meter_power.returned' },
    capabilitiesObj: {
      measure_power: cap(450, 'W', 'Power'),
      'meter_power.consumed': cap(12345.6, 'kWh', 'Imported'),
      'meter_power.returned': cap(4321.1, 'kWh', 'Exported'),
      'measure_power.l1': cap(150, 'W', 'Power L1'),
    },
  },
  plug: {
    id: 'dev-plug',
    name: 'Washing machine plug',
    class: 'socket',
    driverId: 'homey:app:com.fibaro:wall-plug',
    energyObj: {},
    capabilitiesObj: { onoff: { type: 'boolean', value: true, title: 'On' }, measure_power: cap(5, 'W', 'Power'), meter_power: cap(321.4, 'kWh', 'Energy') },
  },
  gas: {
    id: 'dev-gas',
    name: 'Gas meter',
    class: 'sensor',
    driverId: 'homey:app:com.homewizard:energy',
    capabilitiesObj: { meter_gas: cap(4567.89, 'm³', 'Gas') },
  },
  heat: {
    id: 'dev-heat',
    name: 'Heat meter',
    class: 'sensor',
    driverId: 'homey:app:com.cyclone-software.smartgateways:kamstir',
    capabilitiesObj: { meter_heat: cap(123.456, 'GJ', 'Heat'), meter_water: cap(456.7, 'm³', 'Water'), measure_temperature: cap(65, '°C', 'Supply') },
  },
  heatkwh: {
    id: 'dev-heatkwh',
    name: 'District heating DK',
    class: 'sensor',
    driverId: 'homey:app:com.example.fjernvarme:meter',
    capabilitiesObj: { fjernvarme_kwh_day: cap(42.5, 'kWh', 'Today'), meter_water: cap(12.3, 'm³', 'Water'), measure_temperature: cap(40, '°C', 'Return') },
  },
  water: {
    id: 'dev-water',
    name: 'Water meter',
    class: 'sensor',
    driverId: 'homey:app:com.homewizard:watermeter',
    capabilitiesObj: { meter_water: cap(789.12, 'm³', 'Water') },
  },
  solar: {
    id: 'dev-solar',
    name: 'Inverter',
    class: 'solarpanel',
    driverId: 'homey:app:com.solaredge:inverter',
    energyObj: { meterPowerExportedCapability: 'meter_power' },
    capabilitiesObj: { measure_power: cap(1200, 'W', 'Power'), meter_power: cap(8765.4, 'kWh', 'Energy') },
  },
  battery: {
    id: 'dev-bat',
    name: 'Home battery',
    class: 'battery',
    driverId: 'homey:app:nl.sessy:battery',
    energyObj: { homeBattery: true, meterPowerImportedCapability: 'meter_power.charged', meterPowerExportedCapability: 'meter_power.discharged' },
    capabilitiesObj: {
      measure_battery: cap(55, '%', 'Battery'),
      measure_power: cap(-800, 'W', 'Power'),
      'meter_power.charged': cap(1234.5, 'kWh', 'Charged'),
      'meter_power.discharged': cap(1100.2, 'kWh', 'Discharged'),
      target_power: cap(0, 'W', 'Setpoint', { setable: true }),
      target_power_mode: {
        type: 'enum', value: 'auto', title: 'Mode', setable: true,
      },
    },
  },
  goodwe: {
    id: 'dev-goodwe',
    name: 'Read-only battery',
    class: 'battery',
    driverId: 'homey:app:com.example.readonly:battery',
    energyObj: { homeBattery: true, meterPowerImportedCapability: 'meter_power.charged', meterPowerExportedCapability: 'meter_power.discharged' },
    capabilitiesObj: {
      measure_battery: cap(55, '%', 'Battery'),
      measure_power: cap(-800, 'W', 'Power'),
      'meter_power.charged': cap(1234.5, 'kWh', 'Charged'),
      'meter_power.discharged': cap(1100.2, 'kWh', 'Discharged'),
    },
  },
  vendorbat: {
    id: 'dev-vendorbat',
    name: 'Vendor battery',
    class: 'battery',
    driverId: 'homey:app:com.example.vendor:battery',
    energyObj: { homeBattery: true, meterPowerImportedCapability: 'meter_power.charged', meterPowerExportedCapability: 'meter_power.discharged' },
    capabilitiesObj: {
      measure_battery: cap(55, '%', 'Battery'),
      measure_power: cap(-800, 'W', 'Power'),
      'meter_power.charged': cap(1234.5, 'kWh', 'Charged'),
      'meter_power.discharged': cap(1100.2, 'kWh', 'Discharged'),
      vendor_setpoint: cap(0, 'W', 'Charge power', { setable: true }),
    },
  },
  mapbat: {
    id: 'dev-mapbat',
    name: 'Unknown battery',
    class: 'other',
    driverId: 'homey:app:com.example:storage',
    capabilitiesObj: {
      measure_soc_custom: cap(40, '%', 'Fill level'),
      measure_flow_custom: cap(300, 'W', 'Flow'),
    },
  },
  mapbat2: {
    id: 'dev-mapbat2',
    name: 'Two-meter battery',
    class: 'other',
    driverId: 'homey:app:com.example:storage2',
    capabilitiesObj: {
      measure_soc_custom: cap(40, '%', 'Fill level'),
      measure_flow_custom: cap(300, 'W', 'Flow'),
      measure_flow_custom2: cap(250, 'W', 'Flow 2'),
    },
  },
  charger: {
    id: 'dev-charger',
    name: 'Wallbox',
    class: 'evcharger',
    driverId: 'homey:app:com.alfen:charger',
    energyObj: { evCharger: true },
    capabilitiesObj: {
      measure_power: cap(0, 'W', 'Power'),
      meter_power: cap(3456.7, 'kWh', 'Energy'),
      evcharger_charging: {
        type: 'boolean', value: false, title: 'Charging', setable: true,
      },
      evcharger_charging_state: { type: 'enum', value: 'plugged_in', title: 'State' },
      target_charger_current: cap(16, 'A', 'Current', { setable: true }),
    },
  },
  car: {
    id: 'dev-car',
    name: 'Kia',
    class: 'car',
    driverId: 'homey:app:com.kia:car',
    capabilitiesObj: {
      measure_battery: cap(62, '%', 'Battery'),
      meter_distance: cap(23456, 'km', 'Odometer'),
      measure_ev_range: cap(260, 'km', 'Range'),
    },
  },
  dishwasher: {
    id: 'dev-dishwasher',
    name: 'Dishwasher',
    class: 'dishwasher',
    driverId: 'homey:app:com.home-connect:dishwasher',
    capabilitiesObj: {
      onoff: {
        type: 'boolean', value: false, title: 'On', setable: true,
      },
      'bshc_string.remaining_time': {
        type: 'string', value: null, title: 'Remaining time', setable: true,
      },
      'bshc_string.progress': {
        type: 'string', value: null, title: 'Progress', setable: true,
      },
      remote_control_active: { type: 'boolean', value: true, title: 'Remote control' },
      remote_control_start_allowed: { type: 'boolean', value: false, title: 'Remote start' },
    },
  },
  dishplug: {
    id: 'dev-dishplug',
    name: 'Dishwasher plug',
    class: 'socket',
    driverId: 'homey:app:com.fibaro:wall-plug',
    energyObj: {},
    capabilitiesObj: { onoff: { type: 'boolean', value: true, title: 'On' }, measure_power: cap(2, 'W', 'Power'), meter_power: cap(123.4, 'kWh', 'Energy') },
  },
};

Object.values(module.exports).forEach((d) => {
  d.capabilities = Object.keys(d.capabilitiesObj);
});
