/* eslint-disable no-console */

'use strict';

const assert = require('assert');
const FuseLog = require('../../lib/strategies/FuseLog');

let failed = 0;
const test = (name, fn) => {
  try {
    fn();
    console.log(`ok   ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`FAIL ${name}\n     ${err.stack.split('\n').slice(0, 3).join('\n     ')}`);
  }
};

const T0 = Date.UTC(2026, 11, 5, 3, 0, 0);
const feed = (state, from, seconds, fn) => {
  const closed = [];
  for (let s = 0; s < seconds; s += 1) {
    const c = FuseLog.step(state, { now: T0 + ((from + s) * 1000), ...fn(s) });
    if (c) closed.push(c);
  }
  return closed;
};

test('import event: duration, peak, battery and EV response', () => {
  const st = FuseLog.createState();
  const closed = [
    ...feed(st, 0, 5, () => ({ over: false, totalW: 5000, limitW: 7406 })),
    ...feed(st, 5, 20, (s) => ({
      over: true, totalW: 8000 + (s * 10), limitW: 7406, batteryW: 2800 - (s * 300), evW: s > 15 ? 0 : 2600,
    })),
    ...feed(st, 25, 15, () => ({ over: false, totalW: 6000, limitW: 7406 })),
  ];
  assert.strictEqual(closed.length, 1);
  const [e] = closed;
  assert.strictEqual(e.kind, 'import');
  assert.strictEqual(e.durS, 20);
  assert.strictEqual(e.peakW, 8190);
  assert.strictEqual(e.batFromW, 2800);
  assert.strictEqual(e.batToW, 2800 - (19 * 300));
  assert.strictEqual(e.evFromW, 2600);
  assert.strictEqual(e.evToW, 0);
  assert.strictEqual(FuseLog.daySeconds(st), 20);
});

test('export counts the same, short gaps merge into one event', () => {
  const st = FuseLog.createState();
  const closed = [
    ...feed(st, 0, 3, () => ({
      over: true, kind: 'export', totalW: 7600, limitW: 7406, batteryW: 0,
    })),
    ...feed(st, 3, 5, () => ({ over: false, kind: 'export', totalW: 7000 })),
    ...feed(st, 8, 3, () => ({
      over: true, kind: 'export', totalW: 7700, limitW: 7406, batteryW: 1500,
    })),
    ...feed(st, 11, 12, () => ({ over: false, totalW: 5000 })),
  ];
  assert.strictEqual(closed.length, 1);
  assert.strictEqual(closed[0].kind, 'export');
  assert.strictEqual(closed[0].durS, 6);
  assert.strictEqual(closed[0].batToW, 1500);
  assert.strictEqual(FuseLog.daySeconds(st), 6);
});

test('merge window keeps the import kind for the battery response', () => {
  const st = FuseLog.createState();
  feed(st, 0, 20, (s) => ({
    over: true, totalW: 8000, limitW: 7406, batteryW: -3000 + (s * 5),
  }));
  feed(st, 20, 8, (s) => ({
    over: false, kind: 'export', totalW: 5000, batteryW: -2800 + (s * 250),
  }));
  assert.strictEqual(st.open.batToW, -3000);
});

test('nothing_to_cut does not replace an EV action', () => {
  const st = FuseLog.createState();
  feed(st, 0, 3, () => ({ over: true, totalW: 8000, limitW: 7406 }));
  FuseLog.markAction(st, 'ev_off');
  FuseLog.markAction(st, 'nothing_to_cut');
  assert.strictEqual(st.open.action, 'ev_off');
});

test('direction change closes the event; EV action kept', () => {
  const st = FuseLog.createState();
  feed(st, 0, 3, () => ({ over: true, totalW: 8000, limitW: 7406 }));
  FuseLog.markAction(st, 'ev_off');
  const closed = feed(st, 3, 2, () => ({
    over: true, kind: 'export', totalW: 7500, limitW: 7406,
  }));
  assert.strictEqual(closed.length, 1);
  assert.strictEqual(closed[0].action, 'ev_off');
  assert.strictEqual(st.open.kind, 'export');
});

test('day roll resets the seconds, events and seconds survive a restart', () => {
  const st = FuseLog.createState();
  FuseLog.rollDay(st, T0, T0 + 1000);
  feed(st, 0, 4, () => ({ over: true, totalW: 8000, limitW: 7406 }));
  feed(st, 4, 12, () => ({ over: false, totalW: 1000 }));
  const saved = JSON.parse(JSON.stringify(FuseLog.persisted(st)));
  const again = FuseLog.createState(saved);
  assert.strictEqual(FuseLog.daySeconds(again), 4);
  assert.strictEqual(again.events.length, 1);
  assert.strictEqual(FuseLog.rollDay(again, T0 + 2000, T0 + 86400000), true);
  assert.strictEqual(FuseLog.daySeconds(again), 0);
  assert.strictEqual(again.events.length, 1);
});

test('log keeps the last 50 events; summary over 30 days', () => {
  const st = FuseLog.createState();
  for (let i = 0; i < 60; i += 1) {
    FuseLog.step(st, {
      now: T0 + (i * 60000), over: true, totalW: 8000 + i, limitW: 7406,
    });
    FuseLog.step(st, {
      now: T0 + (i * 60000) + 1000 + (i * 1000), over: true, totalW: 8000, limitW: 7406,
    });
    FuseLog.step(st, { now: T0 + (i * 60000) + 30000 + (i * 1000), over: false, totalW: 1000 });
  }
  assert.strictEqual(st.events.length, FuseLog.MAX_EVENTS);
  const sum = FuseLog.summary(st, T0 + 3600000);
  assert.strictEqual(sum.count, 50);
  assert.strictEqual(sum.last.peakW, 8059);
  assert.strictEqual(sum.longest.peakW, 8059);
  assert.strictEqual(FuseLog.summary(st, T0 + (40 * 86400000)).count, 0);
});

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exitCode = failed ? 1 : 0;
