/* eslint-disable no-console */

'use strict';

// Unit cases for lib/flows/PriceFlows.js and lib/helpers/PriceDrivers.js. Run: node test/cases/price_flows.js

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const PriceFlows = require('../../lib/flows/PriceFlows');
const PriceFormula = require('../../lib/PriceFormula');
const PriceDrivers = require('../../lib/helpers/PriceDrivers');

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

const flowsFor = (state) => {
  const device = { priceInterval: 60, state };
  return new PriceFlows(device);
};

(async () => {
  await test('gas interval is 60, power follows the setting', () => {
    assert.strictEqual(PriceDrivers.intervalOf('price', { commodity: 'gas', priceInterval: '15' }), 60);
    assert.strictEqual(PriceDrivers.intervalOf('price', { commodity: 'power', priceInterval: '15' }), 15);
    assert.strictEqual(PriceDrivers.intervalOf('dap15', {}), 15);
  });

  await test('price vs average with a negative average', async () => {
    const f = flowsFor({ pricesNextHours: [0.05], priceNow: 0.05, avg: -0.05 });
    assert.strictEqual(await f.price_vs_avg({ period: 'avg', direction: 'above', percent: 30 }), true);
    assert.strictEqual(await f.price_vs_avg({ period: 'avg', direction: 'below', percent: 30 }), false);
    const g = flowsFor({ pricesNextHours: [0.1], priceNow: 0.1, avg: 0.2 });
    assert.strictEqual(await g.price_vs_avg({ period: 'avg', direction: 'below', percent: 50 }), true);
    assert.strictEqual(await g.price_vs_avg({ period: 'avg', direction: 'above', percent: 0 }), false);
  });

  await test('trigger fires once when it becomes true', () => {
    const f = flowsFor({});
    const args = { device: {}, number: 2, unit: 'hours' };
    const run = (tm, now, prime) => f.triggerEdge('price_x', args, { pricesStartTm: tm, prime }, now);
    assert.strictEqual(run(1, false, true), false); // primed
    assert.strictEqual(run(2, true), true);
    assert.strictEqual(run(3, true), false, 'still true: no fire');
    assert.strictEqual(run(4, false), false);
    assert.strictEqual(run(5, true), true);
  });

  await test('trigger shares the result between flows with the same args', () => {
    const f = flowsFor({});
    const run = (tm, now) => f.triggerEdge('price_x', { device: {}, n: 1 }, { pricesStartTm: tm }, now);
    run(1, false);
    assert.strictEqual(run(2, true), true);
    assert.strictEqual(run(2, true), true);
  });

  await test('trigger does not fire without a known state before', () => {
    const f = flowsFor({});
    assert.strictEqual(f.triggerEdge('price_x', { device: {} }, { pricesStartTm: 1 }, true), false);
    assert.strictEqual(f.triggerEdge('price_y', { device: {} }, { pricesStartTm: 1, prime: true }, true), false);
    assert.strictEqual(f.triggerEdge('price_y', { device: {} }, { pricesStartTm: 2 }, true), false);
  });

  await test('between trigger fires for new args while already true, not after a restart', () => {
    const f = flowsFor({});
    const run = (args, tm, now, prime) => f.triggerEdge('price_block_between', { device: {}, ...args }, { pricesStartTm: tm, prime }, now);
    assert.strictEqual(run({ duration: 45 }, 1, true, true), false, 'primed');
    assert.strictEqual(run({ duration: 45 }, 1, true), false, 'same slot as prime');
    assert.strictEqual(run({ duration: 45 }, 2, true), false, 'still true');
    assert.strictEqual(run({ duration: 60 }, 3, true), true, 'new args, block now');
    assert.strictEqual(run({ duration: 60 }, 3, true), true, 'other flow, same args');
    assert.strictEqual(run({ duration: 60 }, 4, true), false);
    assert.strictEqual(run({ duration: 90 }, 4, false), false);
    assert.strictEqual(run({ duration: 90 }, 5, true), true);
    assert.strictEqual(f.triggerEdge('price_block_next', { device: {}, hours: 5 }, { pricesStartTm: 6 }, true), false, 'rolling window keeps the edge rule');
  });

  await test('window between snaps to the slots that overlap it', () => {
    const windowOf = (interval, t1, t2) => {
      const f = new PriceFlows({ priceInterval: interval, state: {} });
      let got;
      f.getPricesInWindow = (a) => {
        got = `${a.time1}-${a.time2}`;
        return { prices: [1], isNowInWindow: true, currentIndex: 0 };
      };
      f.windowBetween(t1, t2);
      return got;
    };
    assert.strictEqual(windowOf(60, '22:30', '06:30'), '22:00-07:00');
    assert.strictEqual(windowOf(60, '22:30', '22:40'), '22:00-23:00');
    assert.strictEqual(windowOf(60, '7:20', '7:10'), '07:00-07:00', 'about 24 hours stays 24 hours');
    assert.strictEqual(windowOf(60, '0:00', '0:00'), '00:00-00:00');
    assert.strictEqual(windowOf(60, '22:00', '23:50'), '22:00-00:00');
    assert.strictEqual(windowOf(15, 7.3, '8:00'), '07:15-08:00');
    assert.strictEqual(windowOf(15, '7:15', '8:00'), '07:15-08:00');
  });

  await test('find block: also the price limit of the same number of hours, not in one block', async () => {
    const hour = 3600 * 1000;
    const periodStart = new Date(Math.floor(Date.now() / hour) * hour);
    const device = {
      priceInterval: 60,
      timeZone: 'UTC',
      state: { pricesNextHours: [0.30, 0.10, 0.40, 0.12, 0.35, 0.11, 0.50, 0.20] },
      getUTCPeriods: () => ({ periodStart, nowLocal: new Date() }),
    };
    const f = new PriceFlows(device);
    const cheap = await f.price_find_block({
      type: 'lowest', duration: 3, duration_unit: 'hours', hours: 0, time: '',
    });
    assert.strictEqual(cheap.priceLimit, 0.12, 'cheapest 3 separate hours: 0.10, 0.11, 0.12');
    assert.ok(cheap.avgPrice > cheap.priceLimit, 'a block of 3 costs more on average');
    const dear = await f.price_find_block({
      type: 'highest', duration: 2, duration_unit: 'hours', hours: 0, time: '',
    });
    assert.strictEqual(dear.priceLimit, 0.40, 'most expensive 2 separate hours: 0.50, 0.40');
    const pad = (n) => String(n).padStart(2, '0');
    const clockOf = (d) => `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
    device.state.pricesNextHours = [0.05, 0.06, 0.07, 0.40, 0.50];
    const running = await f.price_find_block({
      type: 'lowest', duration: 3, duration_unit: 'hours', hours: 0, time: '',
    });
    assert.strictEqual(running.minutesUntil, 0, 'block in the running hour starts now');
    assert.strictEqual(running.startTime, clockOf(new Date()), 'start time is now, not the past hour');
    assert.strictEqual(running.endTime, clockOf(new Date(periodStart.getTime() + 3 * hour)), 'end time is the block end');
  });

  await test('weekend markup by flow: an amount switches the weekend price on, 0 leaves it as it was', async () => {
    const setBy = async (settings, component, value) => {
      let set = null;
      const f = new PriceFlows({
        log: () => {},
        getName: () => 'p',
        getSettings: () => settings,
        updatePriceSettings: async (v) => {
          set = v;
        },
      });
      await f.price_set_component({ component, value });
      return set;
    };
    const wk = 'fixedMarkupWeekend';
    assert.deepStrictEqual(await setBy({ weekendOn: false }, wk, 0.05), { [wk]: 0.05, weekendOn: true });
    assert.deepStrictEqual(await setBy({ weekendOn: true, [wk]: 0.05 }, wk, 0), { [wk]: 0, weekendOn: true });
    assert.deepStrictEqual(await setBy({ [wk]: 0.05 }, wk, 0), { [wk]: 0, weekendOn: true }, 'older device without the switch');
    assert.deepStrictEqual(await setBy({ weekendOn: false, [wk]: 0 }, wk, 0), { [wk]: 0 });
    assert.deepStrictEqual(await setBy({ weekendOn: true, export_weekendOn: false }, `export_${wk}`, 0), { [`export_${wk}`]: 0 }, 'import does not switch export on');
    assert.deepStrictEqual(await setBy({ export_weekendOn: true }, `export_${wk}`, 0), { [`export_${wk}`]: 0, export_weekendOn: true });
    assert.deepStrictEqual(await setBy({ weekendOn: true }, 'tax', 0), { tax: 0 });
  });

  await test('weekend markup by flow: refused while the weekend has its own times', async () => {
    const wk = 'fixedMarkupWeekend';
    const setBy = async (settings, component) => {
      let set = null;
      await new PriceFlows({
        homey: { __: (k) => k },
        log: () => {},
        getName: () => 'p',
        getSettings: () => settings,
        updatePriceSettings: async (v) => {
          set = v;
        },
      }).price_set_component({ component, value: 0.1 });
      return set;
    };
    const times = { weekendOn: true, [`${wk}TOD`]: '0:0.05' };
    await assert.rejects(setBy(times, wk), /error_weekend_times/);
    await assert.rejects(setBy({ [`export_${wk}TOD`]: '0:0.05' }, `export_${wk}`), /error_weekend_times/);
    assert.deepStrictEqual(await setBy(times, `export_${wk}`), { [`export_${wk}`]: 0.1, export_weekendOn: true });
    assert.deepStrictEqual(await setBy(times, 'tax'), { tax: 0.1 });
  });

  await test('weekend markup 0 by flow: no weekday time markup on a public holiday (issue 372)', async () => {
    const settings = {
      vat: 24,
      fixedMarkupTODInclVat: true,
      fixedMarkupWeekendInclVat: true,
      holidaysAsWeekend: true,
      fixedMarkupWeekend: 0.00001,
      weekendOn: true,
      fixedMarkupTOD: '7:0.02807;9:0.06391;12:0.02807;16:0.06391;20:0.02807;22:0',
    };
    const f = new PriceFlows({
      log: () => {}, getName: () => 'p', getSettings: () => settings, updatePriceSettings: async (v) => Object.assign(settings, v),
    });
    await f.price_set_component({ component: 'fixedMarkupWeekend', value: 0 });
    const market = [11, 16].map((h) => ({ time: new Date(Date.UTC(2027, 0, 1, h)), price: 0.1 }));
    const prices = PriceFormula.applyPrices(market, settings, 'Europe/Tallinn', { holidays: new Set(['2027-01-01']) });
    const plain = PriceFormula.applyPrices(market, { vat: 24 }, 'Europe/Tallinn');
    assert.deepStrictEqual(prices.map((p) => p.importPrice), plain.map((p) => p.importPrice));
  });

  await test('setup view: public holidays alone do not tick the weekend price', () => {
    ['pair', 'repair'].forEach((view) => {
      const html = fs.readFileSync(path.join(__dirname, `../../drivers/price/${view}/setup.html`), 'utf8');
      const part = html.slice(html.indexOf('const QUESTIONS = ['), html.indexOf('const placeHolidays'));
      // eslint-disable-next-line no-new-func
      const wasOn = (values) => new Function('data', 'isWater', 'perM3', 'isFixed', 'exportMode', 'input', `${part}
        const q = QUESTIONS.find((x) => x.key === 'weekend');
        return ['', 'export_'].map((prefix) => wasOn(q, prefix));`)({ values, defs: { fixedMarkupWeekend: { value: 0 }, export_fixedMarkupWeekend: { value: 0 }, holidaysAsWeekend: { value: false } } });
      assert.deepStrictEqual(wasOn({ holidaysAsWeekend: true, export_weekendOn: true, export_fixedMarkupWeekend: 0.02 }), [false, true], view);
      assert.deepStrictEqual(wasOn({ weekendOn: true, fixedMarkupWeekend: 0 }), [true, false], view);
    });
  });

  console.log(failed ? `\n${failed} failed` : '\nall passed');
  process.exitCode = failed ? 1 : 0;
})().catch((err) => {
  console.log(err);
  process.exitCode = 1;
});
