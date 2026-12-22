/* eslint-disable no-console */

'use strict';

// Unit cases for lib/strategies/SolarCurtail.js.
// Run: node test/cases/solar_curtail.js

const assert = require('assert');
const S = require('../../lib/strategies/SolarCurtail');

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

const t0 = Date.UTC(2026, 11, 8, 12, 0);
const base = {
  now: t0, solarW: 4000, totalSolarW: 4000, gridW: -3000, importPrice: 0.2, exportPrice: 0.05, fuseLimitW: 8000, maxW: 5000,
};

test('rule: import < 0 → zero, export < 0 → headroom, else fuse', () => {
  assert.deepStrictEqual(S.rule({ importPrice: -0.01, exportPrice: -0.1, fuseLimitW: 8000 }), { zero: true, allowedW: 0, reason: 'import' });
  assert.strictEqual(S.rule({ importPrice: 0.1, exportPrice: -0.01, fuseLimitW: 8000 }).allowedW, S.HEADROOM_W);
  assert.strictEqual(S.rule({ importPrice: 0.1, exportPrice: 0.01, fuseLimitW: 8000 }).reason, 'fuse');
  assert.strictEqual(S.rule({ importPrice: 0.1, exportPrice: 0.01, fuseLimitW: null }).allowedW, Infinity);
});

test('rule: export headroom from the setting, default when missing', () => {
  assert.strictEqual(S.rule({ importPrice: 0.1, exportPrice: -0.01, headroomW: 0 }).allowedW, 0);
  assert.strictEqual(S.rule({ importPrice: 0.1, exportPrice: -0.01, headroomW: 50 }).allowedW, 50);
  assert.strictEqual(S.rule({ importPrice: 0.1, exportPrice: -0.01, headroomW: NaN }).allowedW, S.HEADROOM_W);
  assert.strictEqual(S.rule({ importPrice: 0.1, exportPrice: -0.01, headroomW: -5 }).allowedW, S.HEADROOM_W);
});

test('rule: max. export from the grid caps export at any price', () => {
  const r = S.rule({
    importPrice: 0.1, exportPrice: 0.05, fuseLimitW: 8000, maxExportW: 0,
  });
  assert.strictEqual(r.allowedW, 0);
  assert.strictEqual(r.reason, 'limit');
  assert.strictEqual(S.rule({
    importPrice: 0.1, exportPrice: 0.05, fuseLimitW: null, maxExportW: 500,
  }).allowedW, 500);
  assert.strictEqual(S.rule({
    importPrice: 0.1, exportPrice: -0.05, maxExportW: 500, headroomW: 100,
  }).allowedW, 100);
  assert.strictEqual(S.rule({
    importPrice: 0.1, exportPrice: 0.05, fuseLimitW: 8000, maxExportW: null,
  }).reason, 'fuse');
});

test('power: max. export 0 → solar follows own use, only after 60 s (batteries first)', () => {
  const st = {};
  const base = {
    solarW: 3000, totalSolarW: 3000, gridW: -1000, maxW: 4000, importPrice: 0.2, exportPrice: 0.05, maxExportW: 0,
  };
  assert.strictEqual(S.decidePower({ ...base, now: 1000 }, st).limitW, null);
  assert.strictEqual(S.decidePower({ ...base, now: 60000 }, st).limitW, null);
  const r = S.decidePower({ ...base, now: 1000 + S.PRICE_ENGAGE_MS }, st);
  assert.strictEqual(r.limitW, 2000);
});

test('power: positive prices, export under the fuse → nothing', () => {
  const st = {};
  assert.strictEqual(S.decidePower(base, st).limitW, null);
  assert.strictEqual(st.active, undefined);
});

test('power: import < 0 → 0 W at once', () => {
  const st = {};
  const r = S.decidePower({ ...base, importPrice: -0.02, exportPrice: -0.1 }, st);
  assert.strictEqual(r.limitW, 0);
  assert.strictEqual(r.started, true);
  assert.strictEqual(st.reason, 'import');
});

test('power: export < 0 → waits 60 s, then limit to use + headroom', () => {
  const st = {};
  const inp = { ...base, exportPrice: -0.02 };
  assert.strictEqual(S.decidePower(inp, st).limitW, null);
  assert.strictEqual(S.decidePower({ ...inp, now: t0 + 59000 }, st).limitW, null);
  const r = S.decidePower({ ...inp, now: t0 + 60000 }, st);
  assert.strictEqual(r.limitW, 4000 - (3000 - S.HEADROOM_W));
  assert.strictEqual(st.reason, 'export');
});

test('power: fuse overload → 10 s, limit to fuse − reserve', () => {
  const st = {};
  const inp = {
    ...base, solarW: 9000, totalSolarW: 9000, gridW: -8500, maxW: 10000,
  };
  S.decidePower(inp, st);
  const r = S.decidePower({ ...inp, now: t0 + 10000 }, st);
  assert.strictEqual(r.limitW, 9000 - (8500 - 7900));
  assert.strictEqual(st.reason, 'fuse');
});

test('power: two inverters share the excess by output', () => {
  const st = {};
  const inp = {
    ...base, solarW: 1000, totalSolarW: 4000, gridW: -2200, exportPrice: -0.02,
  };
  S.decidePower(inp, st);
  assert.strictEqual(S.decidePower({ ...inp, now: t0 + 60000 }, st).limitW, 1000 - (2000 / 4));
});

test('power: limit rises at most halfway, falls at once; released after 2 min at max', () => {
  const st = {
    active: true, limitW: 1000, reason: 'export',
  };
  const up = S.decidePower({
    ...base, solarW: 1000, gridW: 2000, exportPrice: 0.05, fuseLimitW: null,
  }, st);
  assert.strictEqual(up.limitW, 3000);
  const down = S.decidePower({
    ...base, solarW: 3000, totalSolarW: 3000, gridW: -1200, exportPrice: -0.02,
  }, st);
  assert.strictEqual(down.limitW, 3000 - 1000);
  const free = {
    ...base, solarW: 2000, gridW: 4000, exportPrice: 0.05,
  };
  assert.notStrictEqual(S.decidePower(free, st).limitW, null);
  const r = S.decidePower({ ...free, now: t0 + S.RELEASE_MS }, st);
  assert.strictEqual(r.released, true);
  assert.strictEqual(st.active, false);
});

test('switch: off when export costs more than own use earns, back on by forecast', () => {
  const st = {};
  const inp = {
    ...base, solarW: 3000, gridW: -2800, exportPrice: -0.05, importPrice: 0.01,
  };
  assert.strictEqual(S.decideSwitch(inp, st).on, true);
  const off = S.decideSwitch({ ...inp, now: t0 + 60000 }, st);
  assert.strictEqual(off.on, false);
  assert.strictEqual(off.started, true);
  const later = {
    ...base, now: t0 + 60000 + 60000, solarW: 0, gridW: 500, potentialW: 3000, exportPrice: 0.02,
  };
  assert.strictEqual(S.decideSwitch(later, st).on, false);
  const on = S.decideSwitch({ ...later, now: t0 + 60000 + S.SWITCH_MIN_MS }, st);
  assert.strictEqual(on.on, true);
  assert.strictEqual(on.released, true);
});

test('switch: keeps on when own use earns more than export costs', () => {
  const st = {};
  const inp = {
    ...base, solarW: 3000, gridW: -300, exportPrice: -0.05, importPrice: 0.25,
  };
  S.decideSwitch(inp, st);
  assert.strictEqual(S.decideSwitch({ ...inp, now: t0 + 60000 }, st).on, true);
});

test('switch: import < 0 → off at once, stays off while import < 0', () => {
  const st = {};
  const inp = { ...base, importPrice: -0.01, exportPrice: -0.1 };
  assert.strictEqual(S.decideSwitch(inp, st).on, false);
  assert.strictEqual(S.decideSwitch({ ...inp, now: t0 + S.SWITCH_MIN_MS * 2, potentialW: 4000 }, st).on, false);
});

test('power: allowed export 0, load rises: the limit follows the import', () => {
  const st = { active: true, limitW: 500, reason: 'limit' };
  const inp = {
    ...base, solarW: 500, totalSolarW: 500, gridW: 2000, maxExportW: 0,
  };
  assert.strictEqual(S.decidePower(inp, st).limitW, 1500);
  assert.strictEqual(S.decidePower({
    ...inp, solarW: 1500, totalSolarW: 1500, gridW: 1000,
  }, st).limitW, 2000);
  const two = { active: true, limitW: 500, reason: 'limit' };
  assert.strictEqual(S.decidePower({ ...inp, totalSolarW: 1000 }, two).limitW, 1000, 'two inverters share the import');
});

test('max. export: export over the main fuse still engages after 10 s', () => {
  const input = { ...base, maxExportW: 0, gridW: -9000 };
  const p = {};
  S.decidePower(input, p);
  assert.strictEqual(S.decidePower({ ...input, now: t0 + S.FUSE_ENGAGE_MS }, p).started, true);
  const s = {};
  S.decideSwitch(input, s);
  assert.strictEqual(S.decideSwitch({ ...input, now: t0 + S.FUSE_ENGAGE_MS }, s).on, false);
});

test('switch: max. export waits 60 s, a short export switches nothing off', () => {
  const st = {};
  const input = { ...base, maxExportW: 0 };
  const at = (s, gridW = -3000) => S.decideSwitch({ ...input, gridW, now: t0 + (s * 1000) }, st).on;
  assert.deepStrictEqual([at(0), at(40), at(45, 100), at(50), at(105), at(110)], [true, true, true, true, true, false]);
});

test('switch: max. export gives reason limit, the fuse gives fuse', () => {
  const run = (extra, ms) => {
    const st = {};
    S.decideSwitch({ ...base, ...extra }, st);
    S.decideSwitch({ ...base, ...extra, now: t0 + ms }, st);
    return st.reason;
  };
  assert.strictEqual(run({ maxExportW: 0 }, S.PRICE_ENGAGE_MS), 'limit');
  assert.strictEqual(run({ gridW: -9000 }, S.FUSE_ENGAGE_MS), 'fuse');
});

test('write step: small changes skipped, 0 and max always written', () => {
  assert.strictEqual(S.shouldWrite(1000, null, 5000), true);
  assert.strictEqual(S.shouldWrite(1060, 1000, 5000), false);
  assert.strictEqual(S.shouldWrite(1100, 1000, 5000), true);
  assert.strictEqual(S.shouldWrite(0, 30, 5000), true);
  assert.strictEqual(S.shouldWrite(5000, 4990, 5000), true);
});

test('negative export price above the fuse engages after the fuse delay', () => {
  const st = {};
  const input = {
    ...base, gridW: -9000, exportPrice: -0.02, fuseLimitW: 7600,
  };
  assert.strictEqual(S.decidePower(input, st).limitW, null);
  assert.strictEqual(S.decidePower({ ...input, now: t0 + S.FUSE_ENGAGE_MS }, st).started, true);
  const sw = {};
  S.decideSwitch(input, sw);
  assert.strictEqual(S.decideSwitch({ ...input, now: t0 + S.FUSE_ENGAGE_MS }, sw).started, true);
});

if (failed) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log('\nall ok');
