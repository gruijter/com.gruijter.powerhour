/* eslint-disable no-console, max-classes-per-file */

'use strict';

// Weekend price with its own times, also per season (issue #372, forum 4419).
// Run: node test/cases/weekend_times.js

const assert = require('assert');
const fs = require('fs');
const Module = require('module');
const path = require('path');

const load = Module._load;
Module._load = function stub(request, ...args) {
  if (request === 'homey') return { Device: class {}, Driver: class {}, App: class {} };
  return load.call(this, request, ...args);
};
const PriceFormula = require('../../lib/PriceFormula');
const PriceSetup = require('../../lib/helpers/PriceSetup');
const SettingsView = require('../../lib/helpers/SettingsView');
const defs = require('../../lib/helpers/DriverSetupSettings.json').price;
const en = require('../../locales/en.json');

let failed = 0;
const test = async (name, fn) => {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`FAIL ${name}: ${err.message}`);
  }
};

const TZ = 'Europe/Tallinn';
const ESTONIA = {
  vat: 24,
  fixedMarkupTOD: '0:0',
  fixedMarkupTODMonths: '11-3',
  fixedMarkupTODSeason: '9:0.05;12:0;16:0.05;20:0',
  fixedMarkupTODInclVat: true,
  weekendOn: true,
  fixedMarkupWeekend: 0,
  fixedMarkupWeekendInclVat: true,
  fixedMarkupWeekendTOD: '0:0',
  fixedMarkupWeekendTODMonths: '11-3',
  fixedMarkupWeekendTODSeason: '16:0.0212;20:0',
  holidaysAsWeekend: true,
};
const holidays = new Set(['2027-01-01']);
const markupAt = (iso, settings, kind = 'importPrice') => {
  const [out] = PriceFormula.applyPrices([{ time: new Date(iso), price: 0 }], { variableMarkup: -100, ...settings }, TZ, { holidays });
  return Math.round(out[kind] * 10000) / 10000;
};

const views = ['pair', 'repair'].map((v) => fs.readFileSync(path.join(__dirname, `../../drivers/price/${v}/setup.html`), 'utf8'));
const part = (html, from, to) => html.slice(html.indexOf(from), html.indexOf(to, html.indexOf(from)));

class Node {
  constructor(tag, props = {}) {
    Object.assign(this, {
      tag, children: [], style: {}, listeners: {}, parentNode: null, value: '', checked: false,
    }, props);
    if (typeof this.style === 'string') this.style = {};
  }

  appendChild(child) {
    return this.insertBefore(child, null);
  }

  insertBefore(child, before) {
    if (child.parentNode) child.parentNode.children.splice(child.parentNode.children.indexOf(child), 1);
    const at = before ? this.children.indexOf(before) : this.children.length;
    if (at < 0) throw new Error('insertBefore: not a child');
    this.children.splice(at, 0, child);
    child.parentNode = this;
    return child;
  }

  get lastElementChild() {
    return this.children[this.children.length - 1];
  }

  addEventListener(type, fn) {
    (this.listeners[type] = this.listeners[type] || []).push(fn);
  }

  dispatchEvent({ type }) {
    (this.listeners[type] || []).forEach((fn) => fn());
  }
}

const editorOf = (html, values) => {
  const nodes = {};
  const groups = {};
  const box = new Node('div');
  const el = (tag, props) => new Node(tag, props);
  const input = (id) => nodes[id] || null;
  const groupOf = (id) => groups[id] || null;
  const showField = (id, visible) => {
    groups[id].style.display = visible ? '' : 'none';
  };
  const data = {
    values: { ...values },
    defs: Object.fromEntries(Object.entries(defs).map(([id, def]) => [id, { type: def.type, label: def.label.en, value: def.value }])),
  };
  const field = (parent, id, opts = {}) => {
    const group = new Node('div');
    const row = opts.vat ? group.appendChild(new Node('div')) : group;
    nodes[id] = row.appendChild(new Node('input', { value: String(data.values[id] ?? ''), checked: data.values[id] === true, label: opts.label || data.defs[id].label }));
    if (opts.vat) nodes[opts.vat] = row.appendChild(new Node('select'));
    groups[id] = group;
    box.appendChild(group);
  };
  const Homey = { __: (key) => key.split('.').reduce((o, k) => (o || {})[k], en) };
  field('import', 'fixedMarkupWeekend', { vat: 'fixedMarkupWeekendInclVat' });
  const code = part(html, 'const seasonEditor = ', 'const tierEditor = ');
  new Function('data', 'field', 'input', 'groupOf', 'showField', 'byId', 'el', 'Homey', 'Event', `${code}; weekendEditor('import', '');`)( // eslint-disable-line no-new-func
    data, field, input, groupOf, showField, () => box, el, Homey, class {

      constructor(type) {
        this.type = type;
      }

    },
  );
  const visible = () => Object.keys(groups).filter((id) => groups[id].style.display !== 'none');
  const tick = (id, checked) => {
    nodes[id].checked = checked;
    nodes[id].dispatchEvent({ type: 'change' });
  };
  return { nodes, visible, tick };
};

(async () => {
  await test('Estonia: weekend evening peak in winter only, weekdays keep their own peaks', () => {
    assert.strictEqual(markupAt('2027-01-02T15:00:00Z', ESTONIA), 0.0212, 'Saturday 17:00 in winter');
    assert.strictEqual(markupAt('2027-01-02T08:00:00Z', ESTONIA), 0, 'Saturday 10:00 in winter');
    assert.strictEqual(markupAt('2027-01-02T18:00:00Z', ESTONIA), 0, 'Saturday 20:00 in winter');
    assert.strictEqual(markupAt('2027-07-03T14:00:00Z', ESTONIA), 0, 'Saturday 17:00 in summer');
    assert.strictEqual(markupAt('2027-01-04T08:00:00Z', ESTONIA), 0.05, 'Monday 10:00 in winter');
    assert.strictEqual(markupAt('2027-01-04T15:00:00Z', ESTONIA), 0.05, 'Monday 17:00 in winter');
    assert.strictEqual(markupAt('2027-01-01T15:00:00Z', ESTONIA), 0.0212, 'public holiday follows the weekend times');
  });

  await test('only a season: the weekend amount applies in the other months', () => {
    const s = { ...ESTONIA, fixedMarkupWeekendTOD: '', fixedMarkupWeekend: 0.01 };
    assert.strictEqual(markupAt('2027-07-03T14:00:00Z', s), 0.01);
    assert.strictEqual(markupAt('2027-01-02T15:00:00Z', s), 0.0212);
  });

  await test('times of 0 are a real schedule: the old amount is not charged', () => {
    ['0:0', '0', ' 0 : 0 '].forEach((tod) => {
      assert.strictEqual(markupAt('2027-01-02T15:00:00Z', { weekendOn: true, fixedMarkupWeekend: 0.5, fixedMarkupWeekendTOD: tod }), 0, tod);
      assert.strictEqual(markupAt('2027-01-02T15:00:00Z', {
        weekendOn: true, fixedMarkupWeekendTOD: '0:0.3', fixedMarkupWeekendTODMonths: '11-3', fixedMarkupWeekendTODSeason: tod,
      }), 0, `season ${tod}`);
      assert.strictEqual(markupAt('2027-01-04T15:00:00Z', {
        fixedMarkupTOD: '0:0.3', fixedMarkupTODMonths: '11-3', fixedMarkupTODSeason: tod,
      }), 0, `weekday season ${tod}`);
    });
    assert.strictEqual(markupAt('2027-07-05T15:00:00Z', { fixedMarkupTOD: '0:0.3', fixedMarkupTODMonths: '11-3', fixedMarkupTODSeason: '0:0' }), 0.3);
  });

  await test('no weekend times: the formula and prices stay as they were', () => {
    const old = {
      vat: 24, fixedMarkupTOD: '7:0.05;23:0', fixedMarkupWeekend: 0.02, weekendOn: true,
    };
    const empty = {
      ...old, fixedMarkupWeekendTOD: '', fixedMarkupWeekendTODMonths: '', fixedMarkupWeekendTODSeason: '',
    };
    assert.strictEqual(PriceFormula.formulaOf(empty, 'import'), PriceFormula.formulaOf(old, 'import'));
    for (let h = 0; h < 72; h += 1) {
      const iso = new Date(Date.UTC(2027, 0, 1, h)).toISOString();
      assert.strictEqual(markupAt(iso, empty), markupAt(iso, old), iso);
    }
  });

  await test('weekend price off: its times do nothing', () => {
    const s = { ...ESTONIA, weekendOn: false };
    assert.ok(!PriceFormula.formulaOf(s, 'import').includes('weekend'));
    assert.strictEqual(markupAt('2027-01-02T08:00:00Z', s), 0.05);
  });

  await test('export has its own weekend times', () => {
    const s = { export_variableMarkup: -100, export_weekendOn: true, export_fixedMarkupWeekendTOD: '12:0.03;14:0' };
    assert.strictEqual(markupAt('2027-01-02T10:00:00Z', s, 'exportPrice'), 0.03);
    assert.strictEqual(markupAt('2027-01-02T10:00:00Z', s), 0);
  });

  await test('times within the hour need 15-minute prices, a bad value is refused', () => {
    const homey = { __: (key) => key };
    const s = { commodity: 'power', tariffType: 'fixed', fixedMarkupWeekendTOD: '0:0;7:30:0.1' };
    assert.strictEqual(PriceSetup.fixedInterval(s), '15');
    assert.throws(() => PriceSetup.checkTOD(homey, {
      ...s, tariffType: 'dynamic', biddingZone: 'x', priceInterval: '60',
    }), /error_tod_interval/);
    ['', 'export_'].forEach((prefix) => ['', 'Season'].forEach((k) => assert.throws(
      () => PriceSetup.checkTOD(homey, { priceInterval: '15', [`${prefix}fixedMarkupWeekendTOD${k}`]: 'x' }), /error_tod/,
    )));
    assert.throws(() => PriceSetup.checkTOD(homey, { fixedMarkupWeekendTODMonths: '0-3' }));
  });

  for (const [i, html] of views.entries()) {
    const view = ['pair', 'repair'][i];
    await test(`${view} view: without times one tick is the only extra thing on the weekend step`, () => {
      const { nodes, visible } = editorOf(html, { fixedMarkupWeekend: 0.02 });
      assert.deepStrictEqual(visible(), ['fixedMarkupWeekend', 'weekendTimesOn']);
      assert.strictEqual(nodes.weekendTimesOn.checked, false);
    });

    await test(`${view} view: the tick swaps the amount for times from 0:00, with the VAT choice, and back`, () => {
      const { nodes, visible, tick } = editorOf(html, { fixedMarkupWeekend: 0.02 });
      tick('weekendTimesOn', true);
      assert.deepStrictEqual(visible(), ['weekendTimesOn', 'fixedMarkupWeekendTOD', 'weekendSeasonOn']);
      assert.strictEqual(nodes.fixedMarkupWeekendTOD.value, '0:0.02');
      assert.strictEqual(nodes.fixedMarkupWeekendInclVat.parentNode, nodes.fixedMarkupWeekendTOD.parentNode);
      tick('weekendSeasonOn', true);
      assert.ok(visible().includes('fixedMarkupWeekendTODSeason') && visible().includes('fixedMarkupWeekendTODMonths'));
      assert.strictEqual(nodes.fixedMarkupWeekendTODMonths.value, '11-3');
      tick('weekendTimesOn', false);
      assert.deepStrictEqual(visible(), ['fixedMarkupWeekend', 'weekendTimesOn']);
      assert.strictEqual(nodes.fixedMarkupWeekendInclVat.parentNode, nodes.fixedMarkupWeekend.parentNode);
    });

    await test(`${view} view: saved weekend times come back`, () => {
      const { nodes, visible } = editorOf(html, ESTONIA);
      assert.deepStrictEqual([nodes.weekendTimesOn.checked, nodes.weekendSeasonOn.checked], [true, true]);
      assert.ok(!visible().includes('fixedMarkupWeekend'));
      assert.strictEqual(nodes.fixedMarkupWeekendTODSeason.value, ESTONIA.fixedMarkupWeekendTODSeason);
    });

    await test(`${view} view: a season without normal times shows the amount as times from 0:00`, () => {
      const { nodes } = editorOf(html, { ...ESTONIA, fixedMarkupWeekendTOD: '', fixedMarkupWeekend: 0.01 });
      assert.strictEqual(nodes.fixedMarkupWeekendTOD.value, '0:0.01');
    });

    await test(`${view} view: export with only time prices does not open as no export`, () => {
      const modeOf = (values) => {
        const all = { export_variableMarkup: -100, tariffType: 'dynamic', ...values };
        const code = [part(html, 'const defaultOf = ', 'const wasOn = '), part(html, 'const SAME = [', 'const fillExportModes')].join('\n');
        return new Function('data', `${code}; return startExportMode();`)({ defs, values: all, repairing: true }); // eslint-disable-line no-new-func
      };
      assert.strictEqual(modeOf({}), 'none');
      assert.strictEqual(modeOf({ export_weekendOn: true, export_fixedMarkupWeekendTOD: '0:0.05' }), 'fixed');
      assert.strictEqual(modeOf({ export_fixedMarkupWeekendTODMonths: '11-3', export_fixedMarkupWeekendTODSeason: '0:0.05' }), 'fixed');
      assert.strictEqual(modeOf({ export_fixedMarkupTODMonths: '11-3', export_fixedMarkupTODSeason: '0:0.05' }), 'fixed');
    });

    await test(`${view} view: the time fields show the unit`, () => {
      const code = part(html, 'const applyTariffType = ', 'const collect = ');
      const labels = part(html, 'const LABEL_OF = ', '};');
      ['fixedMarkupWeekendTOD', 'fixedMarkupWeekendTODSeason', 'fixedMarkupTODSeason'].forEach((id) => assert.ok(labels.includes(`${id}:`), id));
      const loop = part(code, 'Object.entries(LABEL_OF)', 'setText(`hint_');
      const nodes = {};
      const groupOf = (id) => ({ querySelector: () => id });
      const run = new Function('data', 'groupOf', 'setText', 'prefix', 'perUnit', `${labels}}; ${loop}`); // eslint-disable-line no-new-func
      const texts = { defs: Object.fromEntries(Object.entries(defs).map(([id, d]) => [id, { label: d.label.en }])) };
      ['', 'export_'].forEach((prefix) => run(texts, groupOf, (id, text) => {
        nodes[id] = text;
      }, prefix, 'per kWh'));
      assert.strictEqual(nodes.fixedMarkupWeekendTOD, 'Weekend markup per kWh');
      assert.strictEqual(Object.keys(nodes).length, 6);
      assert.ok(Object.values(nodes).every((t) => t.endsWith(' per kWh')));
    });

    await test(`${view} view: saving keeps the times, clears them without the tick, and copies them to the same export`, () => {
      const collect = (over) => {
        const values = {
          ...ESTONIA, q_weekend: true, weekendTimesOn: true, exportMode: 'market', importMode: 'market', ...over,
        };
        const code = [part(html, 'const commodity = ', 'const hasFloor = '), part(html, 'const QUESTIONS = [', 'const wasOn = '),
          part(html, 'const SAME = [', 'let exportModeTouched'), part(html, 'const collect = ', 'const dayNightDefault')].join('\n');
        const fields = Object.fromEntries(Object.entries(values).map(([id, v]) => [id, { value: v, checked: v === true, tagName: 'INPUT' }]));
        const make = new Function('data', 'radio', 'input', 'matchingDaps', `${code}; return collect();`); // eslint-disable-line no-new-func
        return make({ defs, values }, (name) => ({ commodity: 'power', tariffType: 'dynamic' }[name]), (id) => fields[id] || null, () => []);
      };
      const ids = ['', 'Months', 'Season'].map((k) => `fixedMarkupWeekendTOD${k}`);
      const pick = (v, prefix = '') => ids.map((id) => v[`${prefix}${id}`]);
      const saved = ids.map((id) => ESTONIA[id]);
      assert.deepStrictEqual(pick(collect({})), saved);
      assert.strictEqual(collect({ fixedMarkupWeekend: 0.5 }).fixedMarkupWeekend, 0, 'the hidden amount is not kept');
      assert.strictEqual(collect({ fixedMarkupWeekend: 0.5, exportMode: 'same' }).export_fixedMarkupWeekend, 0);
      assert.strictEqual(collect({ fixedMarkupWeekend: 0.5, weekendTimesOn: false }).fixedMarkupWeekend, 0.5);
      assert.deepStrictEqual(pick(collect({ weekendTimesOn: false })), ['', '', '']);
      assert.deepStrictEqual(pick(collect({ q_weekend: false })), ['', '', '']);
      assert.deepStrictEqual(pick(collect({ exportMode: 'same' }), 'export_'), saved);
    });
  }

  await test('settings page: the weekend line shows the times instead of the amount', () => {
    const homey = { __: (k) => k, i18n: { getLanguage: () => 'en' } };
    const textOf = (settings) => SettingsView.textOf({ homey, driver: { ds: { driverId: 'price' } }, getSettings: () => settings }, {
      fixedMarkupWeekend: defs.fixedMarkupWeekend,
    }, settings, 'fixedMarkupWeekend');
    assert.strictEqual(textOf({ weekendOn: true, fixedMarkupWeekend: 0.02 }), '€ 0.02');
    assert.strictEqual(textOf({ weekendOn: true, fixedMarkupWeekendTOD: '0:0;16:0.02' }), '0:0;16:0.02');
    assert.strictEqual(textOf(ESTONIA), '0:0 (11-3: 16:0.0212;20:0)');
    assert.strictEqual(textOf({ ...ESTONIA, weekendOn: false }), '-');
  });

  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.log(err);
  process.exit(1);
});
