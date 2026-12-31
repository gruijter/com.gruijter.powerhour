/* eslint-disable no-console, max-len, global-require, import/no-dynamic-require, no-await-in-loop, no-promise-executor-return, no-restricted-syntax, @typescript-eslint/no-floating-promises, @typescript-eslint/no-misused-promises, homey-app/global-timers */

'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const Module = require('module');

const ROOT = path.join(__dirname, '..', '..');
const HERE = __dirname;
const PORT = Number(process.env.WALK_PORT) || 8790;
const origLoad = Module._load;
Module._load = function load(request, ...rest) {
  if (request === 'homey') {
    class Base {}
    return {
      Device: Base, Driver: Base, App: Base, SimpleClass: Base, env: {},
    };
  }
  return origLoad.call(this, request, ...rest);
};
const fresh = () => {
  Object.keys(require.cache).filter((k) => k.startsWith(ROOT)).forEach((k) => delete require.cache[k]);
  return {
    PriceDriver: require(`${ROOT}/drivers/price/driver`),
    PriceSetup: require(`${ROOT}/lib/helpers/PriceSetup`),
    manifest: JSON.parse(fs.readFileSync(`${ROOT}/app.json`, 'utf8')),
  };
};

const fakeDevice = (id, name, settings) => ({
  getId: () => id, getName: () => name, getSettings: () => settings, getStoreValue: () => null,
});

const homeOf = (preset, self) => {
  const byDriver = {};
  const add = (driverId, dev) => {
    byDriver[driverId] = byDriver[driverId] || [];
    byDriver[driverId].push(dev);
  };
  (preset.prices || []).forEach((p, i) => add('price', fakeDevice(`p${i}`, p.name, { commodity: p.commodity || 'power', tariff_update_group: p.group })));
  (preset.meters || []).forEach((m, i) => add(m.driver, fakeDevice(`m${i}`, m.name, { tariff_update_group: m.group })));
  if (self) add('price', self);
  const drivers = {
    getDriver: (id) => ({ getDevices: () => byDriver[id] || [] }),
    getDrivers: () => Object.fromEntries(Object.keys(byDriver).map((id) => [id, { getDevices: () => byDriver[id] }])),
  };
  const flows = Object.fromEntries((preset.flows || []).map((f, i) => [`f${i}`, {
    name: f.name,
    enabled: true,
    actions: [{ id: `homey:app:com.gruijter.powerhour:set_tariff_${f.commodity || 'power'}`, args: { group: f.group } }],
  }]));
  const api = preset.flows ? { flow: { getFlows: async () => flows, getAdvancedFlows: async () => ({}) } } : undefined;
  return { drivers, api };
};

const tr = (locale, key) => {
  const v = key.split('.').reduce((o, p) => (o ? o[p] : undefined), locale);
  return typeof v === 'string' ? v : key;
};

let session = null;
let lastSet = null;
let genericSet = null;
const start = async (lang, mode, preset, driverId) => {
  const { PriceDriver, PriceSetup, manifest } = fresh();
  lastSet = null;
  genericSet = null;
  if (driverId && driverId !== 'price') {
    const locale = JSON.parse(fs.readFileSync(`${ROOT}/locales/${lang}.json`, 'utf8'));
    const g = await require('./generic')(ROOT, {
      lang, mode, preset, driverId, tr, locale, manifest,
    });
    session = { handlers: g.handlers, locale };
    genericSet = g.lastSet;
    return;
  }
  const locale = JSON.parse(fs.readFileSync(`${ROOT}/locales/${lang}.json`, 'utf8'));
  const driver = Object.create(PriceDriver.prototype);
  const device = mode === 'repair' ? {
    getId: () => 'self',
    getName: () => preset.name || 'Price NL',
    getSettings: () => ({ ...Object.fromEntries(manifest.drivers.find((d) => d.id === 'price').settings.flatMap((g) => g.children || [g]).map((x) => [x.id, x.value])), ...preset.settings }),
    getStoreValue: () => null,
    applySetup: async (st) => {
      lastSet = st;
    },
  } : null;
  const home = homeOf(preset, device);
  const now = Date.now();
  const hour = now - (now % 3600000);
  driver.priceMarketCache = new Proxy({}, {
    get: () => ({ tm: now, minutes: 60, prices: [{ time: new Date(hour).toISOString(), price: 85 }] }),
  });
  Object.assign(driver, {
    homey: {
      __: (key) => tr(locale, key),
      i18n: { getLanguage: () => lang },
      clock: { getTimezone: () => preset.tz || 'Europe/Amsterdam' },
      geolocation: { getLatitude: () => preset.lat ?? 52.37, getLongitude: () => preset.lon ?? 4.9 },
      drivers: home.drivers,
      app: { manifest, api: home.api },
      manifest,
      settings: { get: () => null },
    },
    log: () => {},
    error: () => {},
    ds: { driverId: 'price' },
  });
  const handlers = {};
  const s = {
    setHandler: (n, fn) => {
      handlers[n] = fn;
    },
    showView: async () => {},
  };
  if (mode === 'repair') {
    PriceSetup.registerRepair(driver, s, device);
  } else {
    PriceSetup.registerPair(driver, s);
  }
  session = { handlers, locale };
};

const inside = (base, file) => {
  const full = path.resolve(base, file);
  if (full !== base && !full.startsWith(`${base}${path.sep}`)) throw Error(`outside ${base}: ${file}`);
  return full;
};
const safeName = (value, name) => {
  if (value !== null && value !== undefined && !/^[\w-]+$/.test(value)) throw Error(`bad ${name}: ${value}`);
  return value;
};

const page = (lang, file, driverId, mode, viewId) => {
  const locale = JSON.parse(fs.readFileSync(`${ROOT}/locales/${lang}.json`, 'utf8'));
  const own = driverId && driverId !== 'price' ? `${ROOT}/drivers/${driverId}/${mode}/${viewId || 'setup'}.html` : null;
  const view = fs.readFileSync(file || own || `${ROOT}/drivers/price/${mode === 'repair' ? 'repair' : 'pair'}/setup.html`, 'utf8');
  return `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/css/homey.css"></head><body class="homey-widget-full">
<div id="__title" style="position:fixed;top:0;left:0;right:0;height:0;overflow:hidden"></div>
<script>
window.LOCALE=${JSON.stringify(locale)};
window.__log=[];
window.Homey={
  __:(k)=>{const v=k.split('.').reduce((o,p)=>o?o[p]:undefined,LOCALE);return typeof v==='string'?v:k;},
  emit:async(n,d)=>{const r=await fetch('/emit/'+n,{method:'POST',body:JSON.stringify(d===undefined?null:d)});const j=await r.json();if(j.error)throw new Error(j.error);return j.result;},
  setTitle:(t)=>{window.__titleText=t;document.title=t;},
  hideLoadingOverlay:()=>{window.__ready=true;},
  alert:(m)=>{window.__log.push('ALERT '+m);},
  createDevice:async(d)=>{window.__log.push('CREATE '+JSON.stringify(d.settings));},
  done:()=>{window.__log.push('DONE');},
  showView:(v)=>{window.__log.push('VIEW '+v);if(v==='loading')fetch('/emit/showView',{method:'POST',body:JSON.stringify('loading')}).then((r)=>r.json()).then((j)=>{window.__log.push(j.error?'ALERT '+j.error:'SAVED');});},
};
</script>
${view}<script>document.querySelectorAll('[data-i18n]').forEach((e)=>{e.textContent=Homey.__(e.dataset.i18n);});</script></body></html>`;
};

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname === '/view') {
      const lang = safeName(url.searchParams.get('lang') || 'en', 'lang');
      const preset = JSON.parse(url.searchParams.get('preset') || '{}');
      const driverId = safeName(url.searchParams.get('driver'), 'driver');
      const mode = safeName(url.searchParams.get('mode') || 'pair', 'mode');
      const file = url.searchParams.get('file') ? inside(path.resolve(ROOT), url.searchParams.get('file')) : null;
      await start(lang, mode, preset, driverId);
      const html = page(lang, file, driverId, mode, safeName(url.searchParams.get('view'), 'view'));
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(html);
      return;
    }
    if (url.pathname.startsWith('/emit/')) {
      const name = url.pathname.slice(6);
      let body = '';
      for await (const c of req) body += c;
      const arg = JSON.parse(body || 'null');
      try {
        const result = await session.handlers[name](arg === null ? undefined : arg);
        res.end(JSON.stringify({ result }));
      } catch (e) {
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }
    if (url.pathname === '/lastset') {
      res.end(JSON.stringify(genericSet ? genericSet() : lastSet));
      return;
    }
    const file = inside(path.resolve(HERE), `.${url.pathname}`);
    if (fs.existsSync(file)) {
      const ext = path.extname(file);
      res.writeHead(200, { 'content-type': { '.css': 'text/css', '.ttf': 'font/ttf' }[ext] || 'application/octet-stream' });
      res.end(fs.readFileSync(file));
      return;
    }
    res.writeHead(404);
    res.end();
  } catch (e) {
    res.writeHead(500);
    res.end(String(e.stack));
  }
}).listen(PORT, '127.0.0.1', () => console.log(`on ${PORT}`));
