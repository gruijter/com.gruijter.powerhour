/* eslint-disable no-console */

'use strict';

// lib/helpers/TaxCorrection.js and the NL tax refund in both planners. Run: node test/cases/tax_correction.js

const assert = require('assert');
const TaxCorrection = require('../../lib/helpers/TaxCorrection');
const lp = require('../../lib/strategies/PrecisePlanner');
const light = require('../../lib/strategies/LightPlanner');

let failed = 0;
const test = (name, fn) => {
  try {
    fn();
    console.log(`ok   ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`FAIL ${name}\n     ${err.message}`);
  }
};

const TZ = 'Europe/Amsterdam';
const NL = TaxCorrection.NL_ZONE;

test('refund per kWh: NL, VAT, off, own formula, fixed tariff', () => {
  const on = {
    taxCorrection: true, biddingZone: NL, tax: 0.1, vat: 21, commodity: 'power',
  };
  assert.ok(Math.abs(TaxCorrection.refundPerKwh(on) - 0.121) < 1e-9);
  assert.strictEqual(TaxCorrection.refundPerKwh({ ...on, taxInclVat: true }), 0.1);
  assert.strictEqual(TaxCorrection.refundPerKwh({ ...on, taxCorrection: false }), null);
  assert.strictEqual(TaxCorrection.refundPerKwh({ ...on, biddingZone: '10Y1001A1001A82H' }), null);
  assert.strictEqual(TaxCorrection.refundPerKwh({ ...on, formula: 'market * 1.21 + 0.2' }), null);
  assert.ok(TaxCorrection.refundPerKwh({ ...on, formula: '(market + tax) * 1.21' }) > 0);
  assert.ok(TaxCorrection.refundPerKwh({ ...on, biddingZone: 'fixed', tariffType: 'fixed' }, 'NL') > 0);
  assert.strictEqual(TaxCorrection.refundPerKwh({ ...on, biddingZone: 'fixed', tariffType: 'fixed' }, 'BE'), null);
  assert.strictEqual(TaxCorrection.refundPerKwh({ ...on, commodity: 'gas' }), null);
  assert.strictEqual(TaxCorrection.lossOf({}), 1.1);
  assert.strictEqual(TaxCorrection.lossOf({ taxCorrectionLoss: 0.5 }), 1.1);
});

test('quarter volumes: min(import, charge) and min(export, discharge)', () => {
  const v = TaxCorrection.quarterVolumes(
    { imp: 10, exp: 5, bats: [{ id: 'a', ch: 1, dis: 1 }] },
    { imp: 12, exp: 5.5, bats: [{ id: 'a', ch: 2.5, dis: 2 }] },
  );
  assert.strictEqual(v.a, 1.5);
  assert.strictEqual(v.e, 0.5);
});

const snap = (imp, exp, ch, dis) => ({ imp, exp, bats: [{ id: 'a', ch, dis }, { id: 'b', ch: 0, dis: 0 }] });
const config = { perKwh: 0.1, c: 1.1 };

test('tick: refund grows per quarter, capped by charge, rolls at month end', () => {
  const q0 = Date.parse('2027-01-31T21:00:00Z');
  let r = TaxCorrection.tick(null, snap(0, 0, 0, 0), { nowMs: q0, tz: TZ, config });
  assert.strictEqual(r.refund, 0);
  r = TaxCorrection.tick(r.state, snap(2, 0, 2, 0), { nowMs: q0 + 15 * 60000, tz: TZ, config });
  assert.strictEqual(r.refund, 0);
  r = TaxCorrection.tick(r.state, snap(2, 1, 2, 1), { nowMs: q0 + 30 * 60000, tz: TZ, config });
  assert.ok(Math.abs(r.refund - 0.11) < 1e-9, `refund ${r.refund}`);
  assert.strictEqual(r.perBattery.a, 1);
  r = TaxCorrection.tick(r.state, snap(2, 3, 2, 3), { nowMs: q0 + 45 * 60000, tz: TZ, config });
  assert.ok(Math.abs(r.state.money.month - 0.2) < 1e-9, `month ${r.state.money.month}`);
  r = TaxCorrection.tick(r.state, snap(2, 3, 2, 3), { nowMs: Date.parse('2027-01-31T23:00:00Z'), tz: TZ, config });
  assert.strictEqual(r.state.a, 0);
  assert.ok(Math.abs(r.state.money.lastMonth - 0.2) < 1e-9);
  assert.strictEqual(r.state.money.month, 0);
  assert.ok(Math.abs(r.state.money.year - 0.2) < 1e-9);
});

test('next month index', () => {
  const start = Date.parse('2027-01-31T22:00:00Z');
  assert.strictEqual(TaxCorrection.nextMonthIdx(start, 15, 96, TZ), 4);
  assert.strictEqual(TaxCorrection.nextMonthIdx(Date.parse('2027-01-10T22:00:00Z'), 15, 96, TZ), null);
});

const N = 96;
const hour = (i) => Math.floor(i / 4) % 24;
const speeds = {
  chargeSpeeds: [{ power: 2200, eff: 0.92 }],
  dischargeSpeeds: [{ power: 2200, eff: 0.95 }],
};
const tax = 0.13;
const bare = Array.from({ length: N }, (_, i) => {
  if (hour(i) < 5) return 0.06;
  return hour(i) >= 17 && hour(i) < 20 ? 0.23 : 0.2;
});
const quiet = Array.from({ length: N }, () => ({
  surplusW: 0, deficitW: 0, usableSurplusW: 0, usableDeficitW: 0,
}));
const opts = (extra = {}) => ({
  prices: bare.map((p) => p + tax),
  exportPrices: bare,
  priceInterval: 15,
  minPriceDelta: 0.02,
  batCapacity: 5,
  soc: 0,
  startMinute: 0,
  net: quiet,
  ...speeds,
  ...extra,
});
const gridKwh = (plan, sign) => Object.values(plan).reduce((s, p) => s + (Math.sign(p.power) === sign
  && (sign > 0 ? p.block === 'charge' : p.block === 'discharge') ? (Math.abs(p.power) * (p.duration || 0)) / 60000 : 0), 0);

[['LP', lp], ['light', light]].forEach(([name, planner]) => {
  test(`${name}: no trading without refund`, () => {
    const plan = planner.plan(opts());
    assert.ok(gridKwh(plan, -1) < 0.1, `exported ${gridKwh(plan, -1)}`);
  });
  test(`${name}: arbitrage with refund (charge night, export evening)`, () => {
    const plan = planner.plan(opts({
      taxRefund: {
        perKwh: tax, c: 1.1, a: 0, e: 0,
      },
    }));
    assert.ok(gridKwh(plan, 1) > 3, `charged ${gridKwh(plan, 1)}`);
    assert.ok(gridKwh(plan, -1) > 3, `exported ${gridKwh(plan, -1)}`);
  });
  test(`${name}: no refund across the month end`, () => {
    const plan = planner.plan(opts({
      taxRefund: {
        perKwh: tax, c: 1.1, a: 0, e: 0, nextMonthIdx: 20,
      },
    }));
    assert.ok(gridKwh(plan, -1) < 0.1, `exported ${gridKwh(plan, -1)}`);
  });
});

const homeNet = Array.from({ length: N }, (_, i) => {
  const w = hour(i) >= 17 && hour(i) < 22 ? 1500 : 0;
  return {
    surplusW: 0, deficitW: w, usableSurplusW: 0, usableDeficitW: w,
  };
});
const homePrices = Array.from({ length: N }, (_, i) => (hour(i) < 5 ? 0.27 : 0.29) + (hour(i) >= 17 && hour(i) < 22 ? 0.02 : 0));
const homeOpts = (extra = {}) => opts({
  prices: homePrices, exportPrices: homePrices.map(() => 0), net: homeNet, ...extra,
});

[['LP', lp]].forEach(([name, planner]) => {
  test(`${name}: grid -> home earns nothing without exports in the month`, () => {
    const plan = planner.plan(homeOpts({
      taxRefund: {
        perKwh: tax, c: 1.1, a: 0, e: 0,
      },
    }));
    assert.ok(gridKwh(plan, 1) < 0.1, `charged ${gridKwh(plan, 1)}`);
  });
  test(`${name}: grid -> home earns the refund after summer exports`, () => {
    const plan = planner.plan(homeOpts({
      taxRefund: {
        perKwh: tax, c: 1.1, a: 0, e: 100,
      },
    }));
    assert.ok(gridKwh(plan, 1) > 3, `charged ${gridKwh(plan, 1)}`);
  });
});

test('light close to LP with refund', () => {
  const o = opts({
    taxRefund: {
      perKwh: tax, c: 1.1, a: 2, e: 0,
    },
  });
  const a = gridKwh(lp.plan(o), -1);
  const b = gridKwh(light.plan(o), -1);
  assert.ok(Math.abs(a - b) < 1.5, `LP ${a} light ${b}`);
});

if (failed) {
  console.log(`${failed} failed`);
  process.exitCode = 1;
}
