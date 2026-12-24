'use strict';

// node test/cases/price_fetch_retry.js — PriceFetchStrategy: unchanged prices are no failure, no extra retry.

const assert = require('assert');
const PriceFetchStrategy = require('../../lib/strategies/PriceFetchStrategy');

const HOUR = 60 * 60 * 1000;
const todayStart = new Date(Date.UTC(2026, 11, 22, 23));
const at = (h) => new Date(todayStart.getTime() + h * HOUR);
const periods = {
  yesterdayStart: at(-24), todayStart, tomorrowStart: at(24), tomorrowEnd: at(48),
};
const stored = Array.from({ length: 48 }, (_, i) => ({ time: at(i), price: 50, provider: 'ENTSOE_GRUIJTER' }));

const fetchWith = (error) => {
  class ENTSOE_GRUIJTER {

    getRateLimit() {
      return { minInterval: 0, maxRandomDelay: 0, revalidateInterval: HOUR };
    }

    async getPrices() {
      throw error;
    }

  }
  const provider = new ENTSOE_GRUIJTER();
  provider.name = 'ENTSOE_GRUIJTER';
  return PriceFetchStrategy.fetchPrices([provider], periods, 'PT60M', async () => {}, null, { storedPrices: stored });
};
const retry = (res) => PriceFetchStrategy.determineRetry(res.prices || (res.unchanged ? stored : null), periods, false, true);

(async () => {
  const same = await fetchWith(Object.assign(Error('Prices unchanged since last fetch'), { notModified: true }));
  assert.strictEqual(same.called, 1);
  assert.strictEqual(same.unchanged, true);
  assert.strictEqual(retry(same), null);

  const failed = await fetchWith(Error('timeout'));
  assert.strictEqual(failed.called, 1);
  assert.strictEqual(failed.unchanged, false);
  assert.strictEqual(retry(failed).minutes, 15);
  console.log('ok   unchanged: no retry, failure: retry');
})().catch((err) => {
  console.log('FAIL', err.message);
  process.exitCode = 1;
});
