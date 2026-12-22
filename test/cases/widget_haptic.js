/* eslint-disable no-console */

'use strict';

// Homey allows haptic feedback only after a touch and throws otherwise (mouse, keyboard, web dashboard): it must
// never stop a widget button (GitHub issue 369). Run: node test/cases/widget_haptic.js

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '../..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const widgets = fs.readdirSync(path.join(ROOT, 'widgets')).filter((w) => fs.existsSync(path.join(ROOT, 'widgets', w, 'public/index.html')));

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

widgets.forEach((w) => {
  test(`${w}: haptic feedback works after a touch and never throws`, () => {
    const window = {};
    vm.runInNewContext(read(`widgets/${w}/public/haptic.js`), { window });
    let calls = 0;
    window.PbthHaptic({
      hapticFeedback() {
        assert.ok(this && this.hapticFeedback, 'called without its object');
        calls += 1;
      },
    });
    assert.strictEqual(calls, 1);
    window.PbthHaptic({
      hapticFeedback() {
        throw new Error('shortPressHapticFeedback can only be called during a user touch or click event.');
      },
    });
    window.PbthHaptic({});
  });
  test(`${w}: the page uses the shared function only`, () => {
    const html = read(`widgets/${w}/public/index.html`);
    assert.ok(!/hapticFeedback/.test(html), 'calls Homey.hapticFeedback directly');
    assert.ok(/PbthHaptic\(Homey\)/.test(html), 'no haptic feedback');
    const tag = html.indexOf('<script src="haptic.js"></script>');
    assert.ok(tag > 0 && tag < html.indexOf('<script>\n'), 'haptic.js not loaded before the page script');
  });
});

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exitCode = failed ? 1 : 0;
