/* eslint-disable no-console */

'use strict';

// Calendar, volume and conditions in prices: lib/helpers/PriceContext.js and lib/PriceFormula.js. Run: node test/cases/price_rules.js

const assert = require('assert');
const PriceFormula = require('../../lib/PriceFormula');
const PriceContext = require('../../lib/helpers/PriceContext');
const SolarBonus = require('../../lib/helpers/SolarBonus');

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
const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-9, `${msg}: ${a} != ${b}`);
const TZ = 'Europe/Amsterdam';
const base = { exchangeRate: 1 };
const one = (iso, settings, ctx = {}, price = 100) => PriceFormula.applyPrices([{ time: new Date(iso), price }], { ...base, ...settings }, TZ, ctx)[0];
const local = (iso) => new Date(new Date(iso).toLocaleString('en-US', { timeZone: TZ }));

test('formula: comparisons and if()', () => {
  const f = PriceFormula.compile('if(market < 0, 0, 0.08) + (market >= 0.1) * 2 + (tier == 1)', PriceFormula.EXPORT_VARS);
  near(f({ market: -0.1, tier: 0 }), 0, 'negative');
  near(f({ market: 0.05, tier: 1 }), 1.08, 'below');
  near(f({ market: 0.1, tier: 0 }), 2.08, 'at');
  ['market => 1', 'if(1, 2)', 'market <> 1', '1 < '].forEach((s) => assert.throws(() => PriceFormula.compile(s, PriceFormula.EXPORT_VARS), s));
  PriceFormula.validate('if(market < 0, 0, market) * tier', 'import');
});

test('season schedule in its months only, wrapping the year end', () => {
  const s = { fixedMarkupTOD: '7:0.05;23:0', fixedMarkupTODMonths: '11-3', fixedMarkupTODSeason: '7:0.1;17:0.2;21:0' };
  near(one('2027-01-13T17:00:00Z', s).importPrice, 0.1 + 0.2, 'jan 18:00 season');
  near(one('2027-03-31T15:00:00Z', s).importPrice, 0.1 + 0.2, 'mar 31 17:00 season');
  near(one('2027-04-01T15:00:00Z', s).importPrice, 0.1 + 0.05, 'apr 17:00 normal');
  near(one('2027-11-01T08:00:00Z', s).importPrice, 0.1 + 0.1, 'nov 09:00 season');
  near(one('2027-04-01T15:00:00Z', { ...s, fixedMarkupTOD: '' }).importPrice, 0.1, 'only a season: rest of year none');
  assert.throws(() => PriceContext.parseMonths('0-3'));
  assert.throws(() => PriceContext.parseMonths('11'));
});

test('holidays count as weekend', () => {
  const s = { fixedMarkupTOD: '0:0.1', fixedMarkupWeekend: 0.02 };
  const ctx = { holidays: new Set(['2027-05-06']) };
  near(one('2027-05-06T10:00:00Z', s, ctx).importPrice, 0.12, 'holiday thursday');
  near(one('2027-05-07T10:00:00Z', s, ctx).importPrice, 0.2, 'friday');
  near(one('2027-05-06T10:00:00Z', s, {}).importPrice, 0.2, 'no holiday list');
});

test('volume tiers: current period at the used kWh, later periods from 0', () => {
  const s = {
    volumeTiers: '0:0;5000:0.05', volumePeriod: 'month', export_volumeTiers: '0:0.1;10:0', export_volumePeriod: 'day',
  };
  const ctx = {
    used: { import: { month: 5200 }, export: { day: 12 }, contract: null },
    nowLocal: local('2027-01-31T12:00:00Z'),
  };
  near(one('2027-01-31T20:00:00Z', s, ctx).importPrice, 0.15, 'this month above 5000');
  near(one('2027-02-01T08:00:00Z', s, ctx).importPrice, 0.1, 'next month from 0');
  near(one('2027-01-31T20:00:00Z', s, ctx).exportPrice, 0.1, 'today above 10 kWh: no export extra');
  near(one('2027-02-01T08:00:00Z', s, ctx).exportPrice, 0.2, 'tomorrow first kWh: extra');
  near(one('2027-01-31T20:00:00Z', s, {}).importPrice, 0.1, 'no grid: first step');
  assert.deepStrictEqual(PriceContext.parseTiers('5000:0,05; 0:0'), [{ from: 0, value: 0 }, { from: 5000, value: 0.05 }]);
  ['5000', 'x:1', '-1:2', '1:'].forEach((v) => assert.throws(() => PriceContext.parseTiers(v), v));
});

test('contract year periods', () => {
  assert.strictEqual(PriceContext.periodKey(new Date(2027, 2, 31), 'contract', '0104'), '2026-04-01');
  assert.strictEqual(PriceContext.periodKey(new Date(2027, 3, 1), 'contract', '0104'), '2027-04-01');
  assert.strictEqual(PriceContext.periodKey(new Date(2027, 3, 1), 'contract', null), '2027');
});

test('bonus stops at its yearly kWh in this contract year only', () => {
  const s = {
    export_vat: 0, export_bonus: true, export_bonusPercent: 30, export_bonusKwh: 5000,
  };
  const ctx = { used: { import: {}, export: { contract: 5001 }, contract: '0104' }, nowLocal: local('2027-03-31T10:00:00Z') };
  near(one('2027-03-31T10:00:00Z', s, ctx).solarExportPrice, 0.1, 'capped');
  near(one('2027-04-01T10:00:00Z', s, ctx).solarExportPrice, 0.13, 'new contract year');
  near(one('2027-03-31T10:00:00Z', s, { ...ctx, used: { ...ctx.used, export: { contract: 10 } } }).solarExportPrice, 0.13, 'below');
  assert.ok(SolarBonus.isActive(s));
});

test('context key changes on a tier step or a holiday list, not on kWh within a step', () => {
  const s = { volumeTiers: '0:0;5000:0.05', volumePeriod: 'month' };
  const ctx = (kwh, holidays = null) => ({ used: { import: { month: kwh }, export: {}, contract: null }, holidays, nowLocal: new Date(2027, 0, 10) });
  assert.strictEqual(PriceContext.keyOf(ctx(100), s), PriceContext.keyOf(ctx(4000), s));
  assert.notStrictEqual(PriceContext.keyOf(ctx(4000), s), PriceContext.keyOf(ctx(5000), s));
  assert.notStrictEqual(PriceContext.keyOf(ctx(100), s), PriceContext.keyOf(ctx(100, new Set(['2027-01-01'])), s));
});

test('build: tiers and season in the generated formula', () => {
  const f = PriceFormula.build({
    vat: 21, volumeTiers: '0:0;5:1', volumeTiersInclVat: true, fixedMarkupTODMonths: '1-2', fixedMarkupTODSeason: '0:1',
  }, 'import');
  assert.ok(f.includes('tier') && f.includes('tod'), f);
  assert.ok(/\* 1\.21 \+ tier/.test(f), f);
});

console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
