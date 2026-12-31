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

const Stekker = require('../providers/Stekker');
const EpexPredictor = require('../providers/EpexPredictor');
const EnergyForecast = require('../providers/EnergyForecast');
const EnergyPriceForecast = require('../providers/EnergyPriceForecast');
const PriceProvider = require('../providers/PriceProvider');

const PROVIDERS = {
  EpexPredictor, EnergyPriceForecast, EnergyForecast, Stekker,
};
const AUTO_ORDER = ['EnergyPriceForecast', 'EpexPredictor', 'EnergyForecast', 'Stekker'];
const AUTO_TAIL = { EnergyPriceForecast: 'EpexPredictor' };

const hasZone = (Provider, biddingZone) => {
  const zones = new Provider().getBiddingZones();
  return Object.keys(zones).some((key) => zones[key].includes(biddingZone));
};

const toStep = (prices, stepMs) => {
  const out = [];
  prices.forEach((p, i) => {
    const start = new Date(p.time).getTime();
    const next = prices[i + 1] ? new Date(prices[i + 1].time).getTime() : null;
    let dur = stepMs;
    if (next) dur = next - start;
    else if (i > 0) dur = start - new Date(prices[i - 1].time).getTime();
    const parts = dur > stepMs && dur % stepMs === 0 ? dur / stepMs : 1;
    for (let k = 0; k < parts; k += 1) out.push({ ...p, time: new Date(start + k * stepMs) });
  });
  return out;
};

class ForecastSource {

  constructor({
    choice, apiKey, biddingZone, only = false,
  }) {
    let names = PROVIDERS[choice] ? [choice, ...AUTO_ORDER.filter((n) => n !== choice)] : AUTO_ORDER;
    if (only) names = PROVIDERS[choice] ? [choice] : [];
    this.providers = names
      .filter((name) => hasZone(PROVIDERS[name], biddingZone))
      .filter((name) => name !== 'EnergyForecast' || (apiKey && apiKey.trim()))
      .map((name) => new PROVIDERS[name]({ biddingZone, apiKey }));
    this.joins = !PROVIDERS[choice] && !only;
    this.cache = new Map();
    this.lastName = null;
  }

  get name() {
    return this.lastName || (this.providers[0] ? this.providers[0].constructor.name : '');
  }

  get available() {
    return this.providers.length > 0;
  }

  async fetchFrom(provider, resolution, log) {
    const { name } = provider.constructor;
    const minInterval = typeof provider.getMinFetchInterval === 'function' ? provider.getMinFetchInterval() : 0;
    const cached = this.cache.get(name);
    if (cached && cached.resolution === resolution && Date.now() - cached.tm < minInterval) return cached.prices;
    let prices = await provider.getPrices({ forecast: true, resolution }).catch((err) => {
      log(`${name} forecast failed: ${err.message}`);
      return null;
    });
    if (!prices || !prices.length) return [];
    if (resolution === 'PT60M') prices = PriceProvider.aggregateTo(prices, 60);
    if (resolution === 'PT15M') prices = toStep(prices, 15 * 60 * 1000);
    prices = prices.map((p) => ({ ...p, forecastProvider: name }));
    if (prices.length) this.cache.set(name, { tm: Date.now(), resolution, prices });
    return prices;
  }

  async getPrices({ resolution }, log = () => {}) {
    for (const provider of this.providers) {
      const { name } = provider.constructor;
      const prices = await this.fetchFrom(provider, resolution, log);
      if (prices.length) {
        this.lastName = name;
        const tail = this.joins && this.providers.find((p) => p.constructor.name === AUTO_TAIL[name]);
        if (!tail) return prices;
        const lastMs = new Date(prices[prices.length - 1].time).getTime();
        const later = (await this.fetchFrom(tail, resolution, log)).filter((p) => new Date(p.time).getTime() > lastMs);
        return prices.concat(later);
      }
    }
    return [];
  }
}

module.exports = ForecastSource;
module.exports.PROVIDERS = PROVIDERS;
module.exports.AUTO_ORDER = AUTO_ORDER;
