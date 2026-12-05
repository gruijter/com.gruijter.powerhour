/* eslint-disable no-console */

'use strict';

// Run: node test/cases/appliance_proposal.js

const assert = require('assert');
const ApplianceModel = require('../../lib/strategies/ApplianceModel');

const TZ = 'Europe/Amsterdam';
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

const MIN = 60 * 1000;
const START = new Date('2026-11-01T00:00:00+01:00').getTime();

const learn = (powerAt, days = 14) => {
  const entries = [];
  for (let t = START; t < START + days * 24 * 60 * MIN; t += 5 * MIN) entries.push({ t, v: powerAt(t) + ((t / (5 * MIN)) % 3) });
  return ApplianceModel.learnHistory(ApplianceModel.initModel(), entries, { timezone: TZ });
};

const minuteOfDay = (t) => Math.floor((t - START) / MIN) % (24 * 60);

test('dishwasher once a day is a program appliance', () => {
  const model = learn((t) => {
    const m = minuteOfDay(t);
    if (m >= 20 * 60 && m < 20 * 60 + 30) return 2000;
    if (m >= 20 * 60 + 30 && m < 21 * 60 + 30) return 100;
    return 2;
  });
  assert.ok(ApplianceModel.isProgramAppliance(model));
});

test('fridge cycling all day is no program appliance', () => {
  const model = learn((t) => (minuteOfDay(t) % 60 < 30 ? 150 : 3));
  assert.ok(!ApplianceModel.isProgramAppliance(model));
});

test('nothing used is no program appliance', () => {
  assert.ok(!ApplianceModel.isProgramAppliance(learn(() => 1)));
});

test('one day of data is not enough', () => {
  const model = learn((t) => (minuteOfDay(t) >= 600 && minuteOfDay(t) < 660 ? 1500 : 1), 1);
  assert.ok(!ApplianceModel.isProgramAppliance(model));
});

if (failed) process.exitCode = 1;
console.log(failed ? `${failed} failed` : 'all passed');
