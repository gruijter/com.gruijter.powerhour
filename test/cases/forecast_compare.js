/* eslint-disable no-console */

'use strict';

// Cache key of the price forecast comparison (test/tools/forecastCompare.js). Run: node test/cases/forecast_compare.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { lossKey, sourceFiles } = require('../tools/forecastCompare');

const chains = [{ first: 'A', list: ['A'] }];
const planner = require.resolve('../../lib/strategies/LightPlanner');
const files = [...sourceFiles(planner)];
const key = lossKey(chains);

assert.strictEqual(lossKey(chains), key, 'same input, same key');
assert.ok(files.includes(planner) && files.includes(require.resolve('../../lib/strategies/BatterySplit')), 'planner and its modules');
assert.notStrictEqual(lossKey([{ first: 'B', list: ['B'] }]), key, 'sources');
assert.notStrictEqual(lossKey(chains, { battery: { batCapacity: 5 } }), key, 'battery');
assert.notStrictEqual(lossKey(chains, { mixes: { 'Mix 1:1': 2 } }), key, 'mix weights');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'losskey-'));
const changed = path.join(dir, 'LightPlanner.js');
fs.writeFileSync(changed, `${fs.readFileSync(planner, 'utf8')}\n`);
assert.notStrictEqual(lossKey(chains, { files: files.map((f) => (f === planner ? changed : f)) }), key, 'planner code');
fs.rmSync(dir, { recursive: true });
console.log('ok   loss cache key');
