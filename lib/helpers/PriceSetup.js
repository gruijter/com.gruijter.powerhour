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

const crypto = require('crypto');
const Homey = require('homey');
const PairSetup = require('./PairSetup');
const DapTakeover = require('./DapTakeover');
const PriceDrivers = require('./PriceDrivers');
const FlowScan = require('./FlowScan');
const PriceZones = require('./PriceZones');
const PriceFormula = require('../PriceFormula');
const SolarBonus = require('./SolarBonus');
const PriceContext = require('./PriceContext');
const PriceCalculator = require('../PriceCalculator');
const PriceFetchStrategy = require('../strategies/PriceFetchStrategy');
const TimeHelpers = require('./TimeHelpers');
const MoneyUnit = require('./MoneyUnit');
const PendingSetup = require('./PendingSetup');
const Flows = require('../flows/Flows');

const PRICE_FIELDS = [
  'fixedMarkup', 'fixedMarkupInclVat', 'variableMarkup', 'tax', 'taxInclVat', 'fixedMarkupTOD', 'fixedMarkupTODInclVat',
  'fixedMarkupWeekend', 'fixedMarkupWeekendInclVat', 'weekendOn', 'vat', 'fixedMarkupTODMonths', 'fixedMarkupTODSeason', 'volumeTiers', 'volumeTiersInclVat',
  'volumePeriod',
];
const ADVANCED_FIELDS = [
  'priceProvider', 'entsoeApiKey', 'forecastProvider', 'energyForecastApiKey', 'variableMarkupAbsPrice', 'export_variableMarkupAbsPrice',
  'formula', 'export_formula', 'decimals', 'priceLevelHours',
];
const FIELDS = [
  'commodity', 'tariffType', 'biddingZone', 'priceInterval', 'currency', 'fetchExchangeRate', 'moneyDecimals', 'forecastEnable',
  ...PRICE_FIELDS, ...PRICE_FIELDS.map((id) => `export_${id}`),
  'marketFloor', 'taxCorrection', 'taxCorrectionLoss', 'export_floor', 'export_floorMin', 'export_floorPercent', 'export_floorBase', 'export_show_chart_line', 'exchangeRate',
  'holidaysAsWeekend', 'export_bonus', 'export_bonusPercent', 'export_bonusFixed', 'export_bonusMarkup', 'export_bonusMax', 'export_bonusKwh', 'export_bonusWindows',
  ...ADVANCED_FIELDS,
  'tariff_update_group',
];
const MARKET_CACHE_MS = 15 * 60 * 1000;

const zoneLabel = (description) => String(description).replace(/_/g, ' ');

const zoneLists = (driver) => {
  if (driver.priceZoneLists) return driver.priceZoneLists;
  const list = (settings) => {
    const zones = {};
    driver.providersFor(settings).forEach((factory) => {
      const Provider = factory();
      Object.entries(new Provider().getBiddingZones()).forEach(([description, id]) => {
        if (!zones[id]) zones[id] = zoneLabel(description);
      });
    });
    return Object.entries(zones).map(([id, label]) => ({ id, label })).sort((a, b) => a.label.localeCompare(b.label));
  };
  driver.priceZoneLists = { power: list({ commodity: 'power' }), gas: list({ commodity: 'gas' }) };
  return driver.priceZoneLists;
};

const fieldDefs = (driver) => {
  const defs = PairSetup.settingDefs(driver);
  const out = {};
  FIELDS.forEach((id) => {
    const def = defs[id];
    if (!def) return;
    out[id] = {
      type: def.type,
      label: PairSetup.text(driver.homey, def.label),
      hint: PairSetup.text(driver.homey, def.info || def.hint),
      value: def.value,
      min: def.min,
      max: def.max,
    };
    if (def.values) out[id].options = def.values.map((v) => ({ id: v.id, label: PairSetup.text(driver.homey, v.label) }));
  });
  return out;
};

const location = (homey) => {
  try {
    const lat = homey.geolocation.getLatitude();
    const lon = homey.geolocation.getLongitude();
    return (Number.isFinite(lat) && Number.isFinite(lon)) ? [lat, lon] : null;
  } catch {
    return null;
  }
};

const homeCountry = (homey) => PriceZones.countryOf(homey.clock.getTimezone(), location(homey));

const startValues = (driver, device, plan = null) => {
  const proposal = PriceZones.propose(driver.homey.clock.getTimezone(), location(driver.homey));
  if (device) {
    const settings = plan ? PendingSetup.planned(device) : device.getSettings();
    const dynamic = settings.tariffType !== 'fixed';
    return {
      ...settings,
      moneyDecimals: MoneyUnit.isDecimals(settings.moneyDecimals) ? Number(settings.moneyDecimals) : MoneyUnit.decimalsOf(settings.fetchExchangeRate),
      powerZone: dynamic && settings.commodity !== 'gas' ? settings.biddingZone : proposal.powerZone,
      gasZone: dynamic && settings.commodity === 'gas' ? settings.biddingZone : proposal.gasZone,
      name: device.getName(),
    };
  }
  const defs = PairSetup.settingDefs(driver);
  const values = {};
  FIELDS.forEach((id) => {
    if (defs[id]) values[id] = defs[id].value;
  });
  return {
    ...values,
    powerZone: proposal.powerZone,
    gasZone: proposal.gasZone,
    currency: proposal.currency,
    fetchExchangeRate: proposal.fetchExchangeRate,
    moneyDecimals: MoneyUnit.decimalsOf(proposal.fetchExchangeRate),
    tariff_update_group: 1,
    name: '',
  };
};

const fixedInterval = (settings) => (settings.commodity !== 'gas' && settings.commodity !== 'water'
  && ['fixedMarkupTOD', 'export_fixedMarkupTOD', 'fixedMarkupTODSeason', 'export_fixedMarkupTODSeason'].some((id) => PriceCalculator.todHasQuarters(settings[id])) ? '15' : '60');

const checkTOD = (homey, settings, labelOf = () => '') => {
  ['fixedMarkupTOD', 'export_fixedMarkupTOD', 'fixedMarkupTODSeason', 'export_fixedMarkupTODSeason'].forEach((id) => {
    const prefix = labelOf(id) ? `${labelOf(id)}: ` : '';
    try {
      PriceCalculator.parseTOD(settings[id]);
    } catch {
      throw Error(`${prefix}${homey.__('price_setup.error_tod')}`);
    }
    if (PriceCalculator.todHasQuarters(settings[id]) && PriceDrivers.intervalOf('price', settings) !== 15) {
      throw Error(`${prefix}${homey.__('price_setup.error_tod_interval')}`);
    }
  });
  try {
    SolarBonus.parseWindows(settings.export_bonusWindows);
  } catch {
    throw Error(homey.__('price_setup.error_bonus_windows'));
  }
  ['', 'export_'].forEach((prefix) => {
    try {
      PriceContext.parseMonths(settings[`${prefix}fixedMarkupTODMonths`]);
      PriceContext.parseTiers(settings[`${prefix}volumeTiers`]);
    } catch {
      throw Error(`${labelOf(`${prefix}volumeTiers`) ? `${labelOf(`${prefix}volumeTiers`)}: ` : ''}${homey.__('price_setup.error_volume')}`);
    }
  });
};

const translateError = (homey, err) => {
  if (err && err.code && String(err.code).startsWith('formula_')) {
    return new Error(homey.__(`error_${err.code}`, { detail: err.detail || '' }));
  }
  return err;
};

const parseValues = (driver, data = {}) => {
  const { homey } = driver;
  const defs = PairSetup.settingDefs(driver);
  const settings = {};
  FIELDS.forEach((id) => {
    const def = defs[id];
    const value = data[id];
    if (!def || value === undefined || value === null) return;
    if (def.type === 'checkbox') {
      settings[id] = !!value;
    } else if (def.type === 'dropdown') {
      if ((def.values || []).some((v) => v.id === String(value))) settings[id] = String(value);
    } else if (def.type === 'number') {
      const blank = String(value).trim() === '';
      let num = blank ? Number(def.value) || 0 : Number(String(value).replace(',', '.'));
      if (!Number.isFinite(num)) throw Error(`${PairSetup.text(homey, def.label)}: ${homey.__('error_value_not_number')}`);
      if (typeof def.min === 'number') num = Math.max(def.min, num);
      if (typeof def.max === 'number') num = Math.min(def.max, num);
      settings[id] = num;
    } else {
      settings[id] = String(value).trim();
    }
  });
  const gas = settings.commodity === 'gas';
  if (settings.commodity === 'water') settings.tariffType = 'fixed';
  if (settings.tariffType === 'fixed') {
    settings.biddingZone = 'fixed';
    settings.description = PairSetup.text(homey, (defs.tariffType.values || []).find((v) => v.id === 'fixed').label);
    settings.priceInterval = fixedInterval(settings);
    settings.fetchExchangeRate = 'NONE';
  } else {
    if (gas) settings.priceInterval = '60';
    const zones = zoneLists(driver)[gas ? 'gas' : 'power'];
    const zone = zones.find((z) => z.id === String(data.biddingZone));
    if (!zone) throw Error(homey.__('price_setup.error_zone'));
    settings.biddingZone = zone.id;
    settings.description = zone.label;
  }
  if (!settings.currency) settings.currency = '€';
  checkTOD(homey, settings, (id) => PairSetup.text(homey, defs[id].label));
  ['formula', 'export_formula'].forEach((id) => {
    if (settings[id]) PriceFormula.validate(settings[id], id === 'export_formula' ? 'export' : 'import');
  });
  settings.formulaInUse = PriceFormula.formulaOf(settings, 'import');
  settings.export_formulaInUse = PriceFormula.formulaOf(settings, 'export');
  return settings;
};

const marketNow = async (driver, settings) => {
  const now = Date.now();
  const interval = PriceDrivers.intervalOf('price', settings);
  if (settings.tariffType === 'fixed') return { time: new Date(TimeHelpers.startOfLocalBlock(now, 60, driver.homey.clock.getTimezone())), price: 0 };
  const inSlot = (prices, minutes) => (prices || []).find((p) => {
    const t = new Date(p.time).getTime();
    return t <= now && now < t + minutes * 60 * 1000;
  });
  const sameZone = PriceDrivers.getDevices(driver.homey)
    .filter((d) => d.getSettings().biddingZone === settings.biddingZone && d.priceInterval === interval);
  for (const device of sameZone) {
    const slot = inSlot(device.rawMarketPrices, device.priceInterval);
    if (slot) return slot;
  }

  const key = `${settings.biddingZone}|${interval}`;
  driver.priceMarketCache = driver.priceMarketCache || {};
  const cached = driver.priceMarketCache[key];
  if (cached && now - cached.tm < MARKET_CACHE_MS) return inSlot(cached.prices, cached.minutes) || null;

  const providers = driver.providersFor(settings).map((factory) => factory())
    .filter((Provider) => Object.values(new Provider().getBiddingZones()).includes(settings.biddingZone));
  PriceFetchStrategy.sortProviders(providers, PriceFetchStrategy.isNordpoolZone(settings.biddingZone));
  const periods = TimeHelpers.getUTCPeriods(driver.homey.clock.getTimezone(), interval);
  const gas = PriceDrivers.isGas('price', settings);
  for (const Provider of providers) {
    try {
      const apiKey = Provider.name === 'ENTSOE' ? Homey?.env?.ENTSOE_API_KEY : '';
      const provider = new Provider({ apiKey, biddingZone: settings.biddingZone });
      // eslint-disable-next-line no-await-in-loop
      const prices = await provider.getPrices({
        dateStart: periods.todayStart, dateEnd: periods.tomorrowStart, resolution: `PT${gas ? 60 : interval}M`,
      });
      if (Array.isArray(prices) && prices.length) {
        const minutes = gas ? 24 * 60 : interval;
        driver.priceMarketCache[key] = { tm: now, prices, minutes };
        const slot = inSlot(prices, minutes);
        if (slot) return slot;
      }
    } catch (err) {
      driver.log('price preview: no market price from', Provider.name, err.message);
    }
  }
  return null;
};

const preview = async (driver, data) => {
  const settings = { exchangeRate: 1, ...parseValues(driver, data) };
  const slot = await marketNow(driver, settings);
  const result = {
    formula: PriceFormula.formulaOf(settings, 'import'),
    exportFormula: PriceFormula.formulaOf(settings, 'export'),
    currency: settings.currency,
    market: null,
    import: null,
    export: null,
  };
  if (!slot) return result;
  const rateKnown = !settings.fetchExchangeRate || settings.fetchExchangeRate === 'NONE';
  const [price] = PriceFormula.applyPrices([{ time: new Date(slot.time), price: slot.price }], settings, driver.homey.clock.getTimezone());
  return {
    ...result,
    currency: rateKnown ? settings.currency : '€',
    market: settings.tariffType === 'fixed' ? null : slot.price / 1000,
    import: price.importPrice,
    export: PriceDrivers.commodityOf('price', settings) === 'power' ? price.exportPrice : null,
    solar: price.solarExportPrice ?? null,
  };
};

const zoneCurrencies = (driver) => Object.fromEntries(zoneLists(driver).power.map((z) => {
  const currency = PriceZones.currencyOfZone(z.id);
  return [z.id, { ...currency, decimals: MoneyUnit.decimalsOf(currency.code) }];
}));

const tariffGroups = (driver) => {
  const out = {};
  ['power', 'gas', 'water'].forEach((commodity) => {
    const driverIds = Flows.TARIFF_GROUP_DRIVER_IDS[commodity];
    const groups = {};
    driverIds.forEach((driverId) => {
      let devices = [];
      try {
        devices = driver.homey.drivers.getDriver(driverId).getDevices();
      } catch {
        return;
      }
      devices.forEach((d) => {
        const group = Number(d.getSettings().tariff_update_group);
        if (group) (groups[group] = groups[group] || []).push(d.getName());
      });
    });
    out[commodity] = Object.keys(groups).map(Number).sort((a, b) => a - b).map((group) => ({ group, names: groups[group] }));
  });
  return out;
};

const tariffFlows = async (driver) => {
  const cards = await FlowScan.appCards(driver.homey).catch((err) => {
    driver.error(err);
    return null;
  });
  return Object.fromEntries(['power', 'gas', 'water'].map((commodity) => [commodity, FlowScan.tariffFlows(cards, commodity)]));
};

const setupData = async (driver, device, plan = null) => ({
  advanced: ADVANCED_FIELDS,
  homeNL: homeCountry(driver.homey) === 'NL',
  tariffFlows: await tariffFlows(driver),
  daps: device ? [] : DapTakeover.oldDevices(driver),
  groups: tariffGroups(driver),
  otherPrices: Object.fromEntries(['power', 'gas', 'water'].map((c) => [c, PriceDrivers.getDevices(driver.homey, { commodity: c }).filter((d) => d !== device).length])),
  nextGroup: Object.fromEntries(['power', 'gas', 'water'].map((c) => [c, PriceDrivers.nextGroup(driver.homey, c)])),
  repairing: !!device,
  defs: fieldDefs(driver),
  zones: zoneLists(driver),
  currencies: zoneCurrencies(driver),
  currencyList: PriceZones.CURRENCY_LIST.map((c) => ({ ...c, decimals: MoneyUnit.decimalsOf(c.code) })),
  values: startValues(driver, device, plan),
  back: device ? 'repair_start' : null,
  plan: plan ? { from: plan.from } : null,
});

const registerPair = (driver, session) => {
  const takeover = DapTakeover.pairSession(driver, session);
  session.setHandler('setup_get', async () => setupData(driver, null));
  session.setHandler('setup_preview', async (data) => preview(driver, data).catch((err) => {
    throw translateError(driver.homey, err);
  }));
  session.setHandler('setup_set', async (data = {}) => {
    takeover.select(data.importFrom);
    let parsed;
    try {
      parsed = parseValues(driver, data);
    } catch (err) {
      throw translateError(driver.homey, err);
    }
    const settings = { exchangeRate: 1, ...takeover.settings(), ...parsed };
    const commodity = PriceDrivers.commodityOf('price', settings);
    const name = String(data.name || '').trim()
      || `${driver.homey.__(`price_setup.name_${commodity}`)} ${settings.description}`;
    takeover.select(data.importFrom, name);
    return {
      device: {
        name,
        data: { id: `${settings.biddingZone}_${crypto.randomBytes(3).toString('hex')}` },
        capabilities: driver.capabilitiesFor(settings),
        settings,
        store: takeover.store(),
      },
    };
  });
};

const registerRepair = (driver, session, device) => {
  driver.log('Repairing of device started', device.getName());
  let choices = null;
  let saved = false;
  let plan = null;
  session.setHandler('start_get', async () => {
    choices = [{
      id: 'price', view: 'setup', part: null, label: driver.homey.__('price_setup.title'), info: '', plan: true,
    }, ...PairSetup.planChoice(driver, device)];
    const wasSaved = saved;
    saved = false;
    plan = null;
    return { choices, saved: PairSetup.savedText(driver, device, wasSaved), plan: PairSetup.planStart(driver, device, choices) };
  });
  session.setHandler('start_set', async (data) => {
    const result = await PairSetup.startSet(driver, device, choices, data);
    plan = result.plan;
    saved = result.saved;
    return result.choice.view;
  });
  session.setHandler('setup_get', async () => setupData(driver, device, plan));
  session.setHandler('setup_preview', async (data) => preview(driver, data).catch((err) => {
    throw translateError(driver.homey, err);
  }));
  session.setHandler('setup_set', async (data = {}) => {
    let settings;
    try {
      settings = parseValues(driver, data);
    } catch (err) {
      throw translateError(driver.homey, err);
    }
    if (plan) {
      await device.planSetup(plan.from, settings);
      saved = 'planned';
    } else {
      await device.applySetup(settings);
      saved = true;
    }
    return { next: 'repair_start' };
  });
  session.setHandler('disconnect', () => {
    driver.log('Repairing of device ended', device.getName());
  });
};

module.exports = {
  registerPair,
  registerRepair,
  zoneLists,
  translateError,
  fixedInterval,
  checkTOD,
  homeCountry,
};
