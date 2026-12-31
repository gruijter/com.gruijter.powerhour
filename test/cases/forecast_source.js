/* eslint-disable no-console */

'use strict';

const assert = require('assert');
const ForecastSource = require('../../lib/strategies/ForecastSource');

const NL = '10YNL----------L';
const CH = '10YCH-SWISSGRIDZ';
const HOUR = 3600000;
const T0 = Date.UTC(2026, 11, 31, 11);
const { PROVIDERS } = ForecastSource;

let failed = 0;
const test = async (name, fn) => {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`FAIL ${name}\n     ${err.message}`);
  }
};

const series = (hours, price, stepMs = HOUR) => Array.from({ length: (hours * HOUR) / stepMs }, (_, i) => ({ time: new Date(T0 + (i * stepMs)), price }));
const stub = (answers) => {
  const calls = [];
  Object.entries(PROVIDERS).forEach(([name, P]) => {
    P.prototype.getPrices = async () => {
      calls.push(name);
      if (!answers[name]) throw Error('down');
      return answers[name];
    };
  });
  return calls;
};
const parts = (prices) => prices.reduce((o, p) => ({ ...o, [p.forecastProvider]: (o[p.forecastProvider] || 0) + 1 }), {});
const steady = (prices, stepMs) => prices.every((p, i) => !i || p.time - prices[i - 1].time === stepMs);

(async () => {
  await test('automatic: EnergyPriceForecast first, EpexPredictor after it', async () => {
    stub({ EnergyPriceForecast: series(48, 10), EpexPredictor: series(168, 20) });
    const s = new ForecastSource({ choice: 'auto', biddingZone: NL });
    const prices = await s.getPrices({ resolution: 'PT60M' });
    assert.deepStrictEqual(parts(prices), { EnergyPriceForecast: 48, EpexPredictor: 120 });
    assert.ok(steady(prices, HOUR));
    assert.strictEqual(s.name, 'EnergyPriceForecast');
  });

  await test('automatic: quarters stay steady when the first source ends in hours', async () => {
    const mixed = [...series(35, 10, HOUR / 4), ...series(48, 10).slice(35)];
    stub({ EnergyPriceForecast: mixed, EpexPredictor: series(168, 20, HOUR / 4) });
    const prices = await new ForecastSource({ biddingZone: NL }).getPrices({ resolution: 'PT15M' });
    assert.strictEqual(prices.length, 168 * 4);
    assert.ok(steady(prices, HOUR / 4));
  });

  await test('automatic: one source down, the other is used', async () => {
    const answers = { EnergyPriceForecast: series(48, 10), EpexPredictor: series(168, 20) };
    stub({ EnergyPriceForecast: answers.EnergyPriceForecast });
    assert.deepStrictEqual(parts(await new ForecastSource({ biddingZone: NL }).getPrices({ resolution: 'PT60M' })), { EnergyPriceForecast: 48 });
    stub({ EpexPredictor: answers.EpexPredictor });
    assert.deepStrictEqual(parts(await new ForecastSource({ biddingZone: NL }).getPrices({ resolution: 'PT60M' })), { EpexPredictor: 168 });
    stub({});
    assert.deepStrictEqual(await new ForecastSource({ biddingZone: NL }).getPrices({ resolution: 'PT60M' }), []);
  });

  await test('automatic: a zone without EpexPredictor', async () => {
    const calls = stub({ EnergyPriceForecast: series(48, 10) });
    assert.deepStrictEqual(parts(await new ForecastSource({ biddingZone: CH }).getPrices({ resolution: 'PT60M' })), { EnergyPriceForecast: 48 });
    assert.deepStrictEqual(calls, ['EnergyPriceForecast']);
  });

  await test('help text: the sources in the order Automatic uses them', () => {
    const { settings } = require('../../drivers/price/driver.compose.json');
    const all = (list) => list.flatMap((s) => [s, ...all(s.children || [])]);
    const { hint } = all(settings).find((s) => s.id === 'view_forecastProvider');
    const names = {
      EnergyPriceForecast: 'energypriceforecast.eu', EpexPredictor: 'EPEX Predictor', EnergyForecast: 'energyforecast.de', Stekker: 'Stekker',
    };
    Object.entries(hint).forEach(([lang, text]) => {
      const at = ForecastSource.AUTO_ORDER.map((id) => text.indexOf(names[id]));
      assert.ok(at.every((v, i) => v >= 0 && (!i || v > at[i - 1])), `${lang}: ${text}`);
    });
  });

  await test('a chosen source is not joined', async () => {
    const calls = stub({ EnergyPriceForecast: series(48, 10), EpexPredictor: series(168, 20) });
    const prices = await new ForecastSource({ choice: 'EnergyPriceForecast', biddingZone: NL }).getPrices({ resolution: 'PT60M' });
    assert.deepStrictEqual(parts(prices), { EnergyPriceForecast: 48 });
    assert.deepStrictEqual(calls, ['EnergyPriceForecast']);
  });

  console.log(failed ? `\n${failed} failed` : '\nall passed');
  process.exitCode = failed ? 1 : 0;
})().catch((err) => {
  console.log(err);
  process.exitCode = 1;
});
