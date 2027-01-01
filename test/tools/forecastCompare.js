/* eslint-disable no-console */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..', '..');
const EpexPredictor = require(path.join(ROOT, 'lib/providers/EpexPredictor'));
const EnergyPriceForecast = require(path.join(ROOT, 'lib/providers/EnergyPriceForecast'));
const EnergyForecast = require(path.join(ROOT, 'lib/providers/EnergyForecast'));
const Stekker = require(path.join(ROOT, 'lib/providers/Stekker'));
const EntsoeGruijter = require(path.join(ROOT, 'lib/providers/EntsoeGruijter'));
const Nordpool = require(path.join(ROOT, 'lib/providers/Nordpool'));
const ForecastSource = require(path.join(ROOT, 'lib/strategies/ForecastSource'));
const LightPlanner = require(path.join(ROOT, 'lib/strategies/LightPlanner'));
const PriceProvider = require(path.join(ROOT, 'lib/providers/PriceProvider'));

const DATA = process.env.PBTH_FORECAST_DATA || path.join(ROOT, 'test', 'zzz_forecasts');
const ZONES = Object.fromEntries([
  ['AT', '10YAT-APG------L', 'Vienna'],
  ['BE', '10YBE----------2', 'Brussels'],
  ['BG', '10YCA-BULGARIA-R', 'Sofia'],
  ['CH', '10YCH-SWISSGRIDZ', 'Zurich'],
  ['CZ', '10YCZ-CEPS-----N', 'Prague'],
  ['DE', '10Y1001A1001A82H', 'Berlin'],
  ['DK1', '10YDK-1--------W', 'Copenhagen'],
  ['DK2', '10YDK-2--------M', 'Copenhagen'],
  ['EE', '10Y1001A1001A39I', 'Tallinn'],
  ['ES', '10YES-REE------0', 'Madrid'],
  ['FI', '10YFI-1--------U', 'Helsinki'],
  ['FR', '10YFR-RTE------C', 'Paris'],
  ['GR', '10YGR-HTSO-----Y', 'Athens'],
  ['HR', '10YHR-HEP------M', 'Zagreb'],
  ['HU', '10YHU-MAVIR----U', 'Budapest'],
  ['IT-CNOR', '10Y1001A1001A70O', 'Rome'],
  ['IT-CSUD', '10Y1001A1001A71M', 'Rome'],
  ['IT-NORD', '10Y1001A1001A73I', 'Rome'],
  ['IT-SARD', '10Y1001A1001A74G', 'Rome'],
  ['IT-SICI', '10Y1001A1001A75E', 'Rome'],
  ['IT-SUD', '10Y1001A1001A788', 'Rome'],
  ['LT', '10YLT-1001A0008Q', 'Vilnius'],
  ['LV', '10YLV-1001A00074', 'Riga'],
  ['NL', '10YNL----------L', 'Amsterdam'],
  ['NO1', '10YNO-1--------2', 'Oslo'],
  ['NO2', '10YNO-2--------T', 'Oslo'],
  ['NO3', '10YNO-3--------J', 'Oslo'],
  ['NO4', '10YNO-4--------9', 'Oslo'],
  ['NO5', '10Y1001A1001A48H', 'Oslo'],
  ['PL', '10YPL-AREA-----S', 'Warsaw'],
  ['PT', '10YPT-REN------W', 'Lisbon'],
  ['RO', '10YRO-TEL------P', 'Bucharest'],
  ['RS', '10YCS-SERBIATSOV', 'Belgrade'],
  ['SE1', '10Y1001A1001A44P', 'Stockholm'],
  ['SE2', '10Y1001A1001A45N', 'Stockholm'],
  ['SE3', '10Y1001A1001A46L', 'Stockholm'],
  ['SE4', '10Y1001A1001A47J', 'Stockholm'],
  ['SI', '10YSI-ELES-----O', 'Ljubljana'],
  ['SK', '10YSK-SEPS-----K', 'Bratislava'],
].map(([name, eic, city]) => [name, { eic, tz: `Europe/${city}` }]));
const PROVIDERS = {
  EpexPredictor, EnergyPriceForecast, EnergyForecast, Stekker,
};
const HOUR = 3600000;
const PAUSE_MS = 1500;
const MAX_TRIES = 3;

const pause = (ms) => new Promise((resolve) => {
  setTimeout(resolve, ms);
});
const zonesOf = (arg) => (arg === 'ALL' ? Object.keys(ZONES) : (arg || 'NL').split(','));
const providersOf = (name) => Object.keys(PROVIDERS).filter((p) => Object.values(new PROVIDERS[p]({}).getBiddingZones()).includes(ZONES[name].eic));

const envFile = path.join(ROOT, 'test', 'zzz_energyforecast.env');
if (fs.existsSync(envFile)) {
  fs.readFileSync(envFile, 'utf8').split('\n').forEach((line) => {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (m) process.env[m[1]] = m[2];
  });
}

const readJson = (file, fallback) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
};

const localDay = (ms, tz) => new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date(ms));

const hourly = (prices) => PriceProvider.aggregateTo(prices.map((p) => ({ time: new Date(p.time), price: p.price })), 60);

const snapTimes = (name) => {
  const dir = path.join(DATA, name);
  return (fs.existsSync(dir) ? fs.readdirSync(dir) : [])
    .map((f) => f.match(/^snap_(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)\.json$/)).filter(Boolean)
    .map(([, y, mo, d, h, mi]) => Date.UTC(y, mo - 1, d, h, mi));
};

const missingHours = (actuals, untilMs) => {
  const known = Object.keys(actuals).map((t) => Date.parse(t));
  const out = [];
  if (!known.length) return out;
  const have = new Set(known);
  for (let ms = Math.min(...known); ms < untilMs; ms += HOUR) if (!have.has(ms)) out.push(ms);
  return out;
};

async function backfill(actuals, zone, tm) {
  const missing = missingHours(actuals, +tm);
  if (!missing.length || !Object.values(new Nordpool({}).getBiddingZones()).includes(zone.eic)) return;
  const prices = [];
  for (const day of new Set(missing.map((ms) => localDay(ms, zone.tz)))) {
    const noon = Date.parse(`${day}T12:00:00Z`);
    prices.push(...await new Nordpool({ biddingZone: zone.eic }).getPrices({
      biddingZone: zone.eic, dateStart: new Date(noon - (14 * HOUR)), dateEnd: new Date(noon + (13 * HOUR)), resolution: 'PT60M',
    }).catch((err) => {
      console.log(`backfill ${day} failed: ${err.message}`);
      return [];
    }));
  }
  const wanted = new Set(missing);
  hourly(prices).filter((p) => wanted.has(p.time.getTime())).forEach((p) => {
    actuals[p.time.toISOString()] = Math.round(p.price * 100) / 100;
  });
  console.log(`backfill: ${missing.length} hours missing, ${missingHours(actuals, +tm).length} left`);
}

const partOfDay = (ms, tz) => {
  const h = Number(new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', hourCycle: 'h23' }).format(new Date(ms)));
  if (h >= 8 && h < 13) return 'morning';
  return h >= 15 ? 'evening' : null;
};

const retryLater = async (dir, tm, tz) => {
  const file = path.join(dir, 'tries.json');
  const key = `${localDay(+tm, tz)} ${partOfDay(+tm, tz)}`;
  const last = readJson(file, {});
  const n = last.key === key ? last.n + 1 : 1;
  fs.writeFileSync(file, JSON.stringify({ key, n }));
  return n < MAX_TRIES;
};

async function collect(zoneNames) {
  const tm = new Date();
  for (const name of zoneNames) {
    const zone = ZONES[name];
    if (!zone) {
      console.log(`unknown zone ${name}`);
      continue;
    }
    const dir = path.join(DATA, name);
    fs.mkdirSync(dir, { recursive: true });

    const actualsFile = path.join(dir, 'actuals.json');
    const actuals = readJson(actualsFile, {});
    const market = await new EntsoeGruijter({}).getPrices({
      biddingZone: zone.eic, dateStart: new Date(tm - 3 * 24 * HOUR), dateEnd: new Date(+tm + 2 * 24 * HOUR), resolution: 'PT60M',
    }).catch(() => null)
      || await new Stekker({ biddingZone: zone.eic }).getPrices({ resolution: 'PT60M' }).catch(() => []);
    hourly(market).forEach((p) => {
      actuals[p.time.toISOString()] = Math.round(p.price * 100) / 100;
    });
    await backfill(actuals, zone, tm);
    fs.writeFileSync(actualsFile, JSON.stringify(actuals));
    const knownUntil = Math.max(0, ...Object.keys(actuals).map((t) => Date.parse(t))) + HOUR;

    const snap = { tm: tm.toISOString(), knownUntil: new Date(knownUntil).toISOString(), forecasts: {} };
    for (const [pName, P] of Object.entries(PROVIDERS)) {
      const apiKey = pName === 'EnergyForecast' ? process.env.ENERGYFORECAST_API_KEY : '';
      if (pName === 'EnergyForecast' && !apiKey) continue;
      const provider = new P({ biddingZone: zone.eic, apiKey });
      if (!Object.values(provider.getBiddingZones()).includes(zone.eic)) continue;
      try {
        const prices = await provider.getPrices({ forecast: true, resolution: 'PT15M' });
        snap.forecasts[pName] = hourly(prices).filter((p) => p.time >= knownUntil)
          .map((p) => [p.time.toISOString(), Math.round(p.price * 100) / 100]);
      } catch (err) {
        snap.forecasts[pName] = { error: err.message };
      }
    }
    const failed = Object.values(snap.forecasts).every((f) => !Array.isArray(f));
    if (failed && await retryLater(dir, tm, zone.tz)) {
      console.log(`${name} ${tm.toISOString()} no forecasts, retry later`);
      continue;
    }
    const file = path.join(dir, `snap_${tm.toISOString().slice(0, 16).replace(/[-:]/g, '')}.json`);
    fs.writeFileSync(file, JSON.stringify(snap));
    const counts = Object.entries(snap.forecasts).map(([n, f]) => `${n} ${Array.isArray(f) ? f.length : f.error}`).join(', ');
    console.log(`${name} ${tm.toISOString()} known until ${snap.knownUntil}: ${counts}`);
  }
}

function bestWindow(times, values, hours) {
  let best = null;
  for (let i = 0; i + hours <= times.length; i += 1) {
    if (times[i + hours - 1] - times[i] !== (hours - 1) * HOUR) continue;
    const avg = values.slice(i, i + hours).reduce((a, v) => a + v, 0) / hours;
    if (!best || avg < best.avg) best = { start: times[i], avg };
  }
  return best;
}

function report(name, windowHours) {
  const zone = ZONES[name];
  const dir = path.join(DATA, name);
  const actuals = readJson(path.join(dir, 'actuals.json'), {});
  const snaps = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.startsWith('snap_')).sort()
    .map((f) => readJson(path.join(dir, f), null))
    .filter(Boolean) : [];
  const stats = {};
  const add = (pName, lead, key, value) => {
    const id = `${pName}|${lead}`;
    if (!stats[id]) {
      stats[id] = {
        pName, lead, abs: [], err: [], days: 0, extra: [], hits: 0,
      };
    }
    stats[id][key].push(value);
  };

  snaps.forEach((snap) => {
    const snapDay = localDay(Date.parse(snap.tm), zone.tz);
    Object.entries(snap.forecasts).forEach(([pName, f]) => {
      if (!Array.isArray(f)) return;
      const byDay = new Map();
      f.forEach(([t, v]) => {
        const ms = Date.parse(t);
        if (actuals[t] === undefined) return;
        const day = localDay(ms, zone.tz);
        if (!byDay.has(day)) byDay.set(day, []);
        byDay.get(day).push({ ms, f: v, a: actuals[t] });
      });
      byDay.forEach((rows, day) => {
        if (rows.length < 23) return;
        const lead = `D+${Math.round((Date.parse(day) - Date.parse(snapDay)) / (24 * HOUR))}`;
        rows.forEach((r) => {
          add(pName, lead, 'abs', Math.abs(r.f - r.a));
          add(pName, lead, 'err', r.f - r.a);
        });
        const times = rows.map((r) => r.ms);
        const fBest = bestWindow(times, rows.map((r) => r.f), windowHours);
        const aBest = bestWindow(times, rows.map((r) => r.a), windowHours);
        if (!fBest || !aBest) return;
        const i = times.indexOf(fBest.start);
        const aInF = rows.slice(i, i + windowHours).reduce((a, r) => a + r.a, 0) / windowHours;
        stats[`${pName}|${lead}`].days += 1;
        add(pName, lead, 'extra', aInF - aBest.avg);
        if (fBest.start === aBest.start) stats[`${pName}|${lead}`].hits += 1;
      });
    });
  });

  const mean = (a) => (a.length ? a.reduce((x, v) => x + v, 0) / a.length : NaN);
  const rows = Object.values(stats).filter((s) => s.days > 0)
    .sort((a, b) => a.lead.localeCompare(b.lead) || mean(a.abs) - mean(b.abs))
    .map((s) => ({
      Lead: s.lead,
      Provider: s.pName,
      Days: s.days,
      'MAE ct/kWh': (mean(s.abs) / 10).toFixed(2),
      'Bias ct/kWh': (mean(s.err) / 10).toFixed(2),
      [`${windowHours}h window extra ct/kWh`]: (mean(s.extra) / 10).toFixed(2),
      'Exact window': `${s.hits}/${s.days}`,
    }));
  console.log(`${name}: ${snaps.length} snapshots, ${Object.keys(actuals).length} actual hours; whole days only, hourly averages`);
  if (!rows.length) {
    console.log('No forecast day has published prices yet.');
    return;
  }
  console.table(rows);
}

const REPEAT = 'Repeat last day';
const MIXES = { 'Mix 1:1': 1, 'Mix 3:1': 3 };
const mixPair = (name) => {
  const has = providersOf(name);
  const pair = ForecastSource.AUTO_ORDER.filter((p) => has.includes(p)).slice(0, 2);
  return pair.length === 2 ? pair : null;
};
const addMixes = (name, f) => {
  const pair = mixPair(name);
  if (!pair || pair.some((p) => !f[p])) return f;
  const [a, b] = pair.map((p) => f[p]);
  const both = [...a.keys()].filter((ms) => b.has(ms));
  if (!both.length) return f;
  const mixes = Object.entries(MIXES).map(([mix, w]) => [mix, new Map(both.map((ms) => [ms, ((w * a.get(ms)) + b.get(ms)) / (w + 1)]))]);
  return { ...f, ...Object.fromEntries(mixes) };
};
const chainsOf = (name) => {
  const has = providersOf(name);
  const auto = ForecastSource.AUTO_ORDER.find((p) => has.includes(p) && p !== 'EnergyForecast') || has[0];
  const pair = mixPair(name);
  const epex = has.includes('EpexPredictor') ? ['EpexPredictor'] : [];
  const mixes = pair ? Object.keys(MIXES).map((mix) => ({
    first: mix, auto: false, list: [mix, ...epex], label: `${mix} ${pair.join(' and ')}`,
  })) : [];
  return ForecastSource.AUTO_ORDER.filter((p) => has.includes(p)).map((p) => {
    const tail = p !== 'EpexPredictor' && has.includes('EpexPredictor');
    return {
      first: p, auto: p === auto, list: tail ? [p, 'EpexPredictor'] : [p], label: `${p}${tail ? ' + Epex' : ''}${p === auto ? ' (automatic)' : ''}`,
    };
  }).concat(mixes);
};
const EXTREME_HOURS = 4;
const SPREAD = 'price spread used';
const mean = (a) => (a.length ? a.reduce((x, v) => x + v, 0) / a.length : NaN);
const ct = (v) => (Number.isFinite(v) ? (v / 10).toFixed(1) : '-');

const loadData = (name) => {
  const dir = path.join(DATA, name);
  const act = new Map(Object.entries(readJson(path.join(dir, 'actuals.json'), {})).map(([t, v]) => [Date.parse(t), v]));
  const snaps = (fs.existsSync(dir) ? fs.readdirSync(dir) : []).filter((f) => f.startsWith('snap_')).sort()
    .map((f) => readJson(path.join(dir, f), null)).filter(Boolean)
    .map((s) => ({
      tm: Date.parse(s.tm),
      known: Date.parse(s.knownUntil),
      f: addMixes(name, Object.fromEntries(Object.entries(s.forecasts).filter(([, f]) => Array.isArray(f) && f.length)
        .map(([p, f]) => [p, new Map(f.map(([t, v]) => [Date.parse(t), v]))]))),
    }));
  return {
    name, act, snaps, tz: ZONES[name].tz,
  };
};

const daySamples = ({ act, snaps, tz }, lead, inPeriod) => {
  const byDay = new Map();
  [...act.keys()].sort((a, b) => a - b).forEach((ms) => {
    const day = localDay(ms, tz);
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push(ms);
  });
  return snaps.map((s) => {
    const day = new Date(Date.parse(localDay(s.tm, tz)) + (lead * 24 * HOUR)).toISOString().slice(0, 10);
    const hours = (byDay.get(day) || []).filter((ms) => ms >= s.known);
    if (!inPeriod(day) || hours.length < 23) return null;
    const names = Object.keys(s.f).filter((p) => hours.filter((ms) => s.f[p].has(ms)).length >= hours.length - 1);
    return names.length ? { s, hours, names } : null;
  }).filter(Boolean);
};

const quality = (data, lead, inPeriod) => {
  let samples = daySamples(data, lead, inPeriod);
  const names = [...Object.keys(PROVIDERS), ...Object.keys(MIXES)].filter((p) => samples.filter((x) => x.names.includes(p)).length >= samples.length / 2 && samples.length);
  samples = samples.filter((x) => names.every((p) => x.names.includes(p)));
  const rows = names.map((p) => {
    const o = {
      low: [], high: [], rest: [], lowBias: [], highBias: [], spread: [],
    };
    samples.forEach(({ s, hours }) => {
      const f = s.f[p];
      const list = hours.filter((ms) => f.has(ms)).map((ms) => ({ a: data.act.get(ms), f: f.get(ms) }));
      const real = [...list].sort((x, y) => x.a - y.a);
      const chosen = [...list].sort((x, y) => x.f - y.f);
      const low = real.slice(0, EXTREME_HOURS);
      const high = real.slice(-EXTREME_HOURS);
      const err = (x) => x.f - x.a;
      low.forEach((x) => o.low.push(Math.abs(err(x))) && o.lowBias.push(err(x)));
      high.forEach((x) => o.high.push(Math.abs(err(x))) && o.highBias.push(err(x)));
      real.slice(EXTREME_HOURS, -EXTREME_HOURS).forEach((x) => o.rest.push(Math.abs(err(x))));
      const spread = (l) => mean(l.slice(-EXTREME_HOURS).map((x) => x.a)) - mean(l.slice(0, EXTREME_HOURS).map((x) => x.a));
      o.spread.push([spread(chosen), spread(real)]);
    });
    const sum = (i) => o.spread.reduce((a, x) => a + x[i], 0);
    return {
      Provider: p,
      '4 cheapest h': `${ct(mean(o.low))} (${ct(mean(o.lowBias))})`,
      '4 dearest h': `${ct(mean(o.high))} (${ct(mean(o.highBias))})`,
      'other h': ct(mean(o.rest)),
      [SPREAD]: `${Math.round((100 * sum(0)) / sum(1))}%`,
    };
  });
  return { days: samples.length, rows };
};

const BATTERY = {
  batCapacity: 9.9,
  chargeSpeeds: [{ power: 4400, eff: 0.893 }, { power: 2700, eff: 0.917 }],
  dischargeSpeeds: [{ power: 3300, eff: 0.915 }, { power: 2700, eff: 0.922 }],
  minPriceDelta: 0.03,
  wearCost: 0.07,
  priceInterval: 60,
  startMinute: 0,
};
const importPrice = (m) => (m * 0.00121) + 0.1244;
const exportPrice = (m) => m * 0.001;
const PLAN_HOURS = 48;

const sourceFiles = (file, seen = new Set()) => {
  if (seen.has(file) || file.includes('node_modules') || !require.cache[file]) return seen;
  seen.add(file);
  require.cache[file].children.forEach((m) => sourceFiles(m.id, seen));
  return seen;
};
const lossKey = (chains, { battery = BATTERY, mixes = MIXES, files = [...sourceFiles(require.resolve(path.join(ROOT, 'lib/strategies/LightPlanner')))] } = {}) => {
  const hash = crypto.createHash('sha1');
  hash.update(JSON.stringify([battery, mixes, PLAN_HOURS]));
  [importPrice, exportPrice, addMixes, allLosses].forEach((fn) => hash.update(String(fn))); // eslint-disable-line no-use-before-define
  files.map((f) => fs.readFileSync(f, 'utf8')).sort().forEach((text) => hash.update(text));
  return JSON.stringify({ chains, version: hash.digest('hex') });
};

const allLosses = (data) => {
  const hourOf = new Intl.DateTimeFormat('en-GB', { timeZone: data.tz, hour: '2-digit', hourCycle: 'h23' });
  const loadW = (ms) => {
    const h = Number(hourOf.format(new Date(ms)));
    if (h >= 17 && h < 22) return 500;
    return h >= 8 ? 450 : 280;
  };
  const chains = chainsOf(data.name);
  const file = path.join(DATA, data.name, 'losses.json');
  const key = lossKey(chains);
  const saved = readJson(file, {});
  const cache = saved.key === key ? saved.plans : {};
  const before = Object.keys(cache).length;
  data.snaps.filter((s) => !cache[s.tm]).forEach((s) => {
    const t0 = Math.floor(s.tm / HOUR) * HOUR;
    const times = Array.from({ length: PLAN_HOURS }, (_, i) => t0 + (i * HOUR));
    const known = Math.round((s.known - t0) / HOUR);
    if (known <= 0 || known >= 40 || times.some((ms) => !data.act.has(ms))) return;
    const real = times.map((ms) => data.act.get(ms));
    const last = times.map((ms, i) => {
      if (i < known) return real[i];
      const back = Math.ceil((ms - s.known + 1) / (24 * HOUR)) * 24 * HOUR;
      return data.act.get(ms - back);
    });
    if (last.includes(undefined)) return;
    const views = chains.filter(({ first }) => s.f[first] && s.f[first].has(times[known])).map(({ first, list }) => [first, times.map((ms, i) => {
      if (i < known) return real[i];
      const p = list.find((n) => s.f[n] && s.f[n].has(ms));
      return p ? s.f[p].get(ms) : last[i];
    })]);
    if (!views.length) return;
    views.push([REPEAT, last]);
    const net = times.map((ms) => ({
      surplusW: 0, deficitW: loadW(ms), usableSurplusW: 0, usableDeficitW: loadW(ms),
    }));
    const endPrice = importPrice(mean(real));
    const solve = (m, soc, from) => LightPlanner.plan({
      ...BATTERY, prices: m.slice(from).map(importPrice), exportPrices: m.slice(from).map(exportPrice), net: net.slice(from), soc, endPrice,
    });
    const cost = (plan, from, n) => Array.from({ length: n }, (_, i) => {
      const kw = plan[i].power / 1000;
      const grid = (loadW(times[from + i]) / 1000) + kw;
      return (grid * (grid > 0 ? importPrice : exportPrice)(real[from + i])) + (Math.abs(kw) * 0.05);
    }).reduce((a, v) => a + v, 0);
    const total = (view) => {
      const first = solve(view, 50, 0);
      const second = solve(real, first[known - 1].soc, known);
      return cost(first, 0, known) + cost(second, known, PLAN_HOURS - known)
        - ((second[PLAN_HOURS - known - 1].soc / 100) * BATTERY.batCapacity * ((endPrice * 0.922) - 0.05));
    };
    const best = total(real);
    cache[s.tm] = { day: localDay(s.tm, data.tz), loss: Object.fromEntries(views.map(([c, v]) => [c, Math.round((total(v) - best) * 1e4) / 100])) };
  });
  if (Object.keys(cache).length > before) fs.writeFileSync(file, JSON.stringify({ key, plans: cache }));
  return Object.values(cache);
};

const plannerLoss = (data, inPeriod) => {
  if (!data.losses) data.losses = allLosses(data);
  const plans = data.losses.filter((x) => inPeriod(x.day));
  const names = [...chainsOf(data.name).map((c) => c.first), REPEAT].filter((c) => plans.length && plans.filter((x) => c in x.loss).length >= plans.length / 2);
  const same = plans.filter((x) => names.every((c) => c in x.loss));
  const per = (fn) => Object.fromEntries(names.map((c) => [c, fn(same.map((x) => x.loss[c]))]));
  return { n: same.length, mean: per(mean), worst: per((l) => Math.max(...l)) };
};

const monthsOf = ({ act, tz }) => [...new Set([...act.keys()].sort((a, b) => a - b).map((ms) => localDay(ms, tz).slice(0, 7)))];

const table = (rows) => {
  if (!rows.length) return '  no data\n';
  const cols = Object.keys(rows[0]);
  const width = cols.map((c) => Math.max(c.length, ...rows.map((r) => String(r[c]).length)));
  const line = (cells) => `  ${cells.map((v, i) => String(v).padEnd(width[i])).join('  ')}\n`;
  return line(cols) + rows.map((r) => line(cols.map((c) => r[c]))).join('');
};

function compareText(data, months, title) {
  const { name } = data;
  const inPeriod = (day) => months.includes(day.slice(0, 7));
  let out = `${name} ${title}\nError in ct/kWh, market price; (bias: + is too high)\n`;
  [1, 2].forEach((lead) => {
    const q = quality(data, lead, inPeriod);
    out += `\n${lead === 1 ? 'Next day' : 'Day after'}, same ${q.days} days\n${table(q.rows)}`;
  });
  const loss = plannerLoss(data, inPeriod);
  const label = (c) => (chainsOf(name).find((x) => x.first === c) || { label: c }).label;
  out += `\nBattery planner: ct lost per 48 h plan against a perfect forecast, ${loss.n} plans (battery and tariff as in NL)\n`;
  out += table(loss.n ? Object.keys(loss.mean).map((c) => ({ Source: label(c), mean: loss.mean[c].toFixed(1), worst: loss.worst[c].toFixed(0) })) : []);
  if (months.length > 1) {
    const rows = months.map((m) => {
      const inMonth = (day) => day.startsWith(m);
      const q = quality(data, 1, inMonth);
      const l = plannerLoss(data, inMonth);
      return {
        Month: m,
        days: q.days,
        ...Object.fromEntries(providersOf(name).map((p) => [`${p} spread`, (q.rows.find((r) => r.Provider === p) || {})[SPREAD] || '-'])),
        plans: l.n,
        ...Object.fromEntries([...chainsOf(name).map((c) => c.first), REPEAT].map((c) => [`loss ${c}`, l.n && c in l.mean ? l.mean[c].toFixed(1) : '-'])),
      };
    });
    out += `\nPer month\n${table(rows)}`;
  }
  return out;
}

const YEAR_MONTHS = 12;
const ALL_FROM = '2026-12';
const MIN_DAYS = 5;
const MARGIN_CT = 0.5;
const GRACE_MS = 3 * 24 * HOUR;
const SHORT = {
  EnergyPriceForecast: 'EPF', EpexPredictor: 'Epex', EnergyForecast: 'EF', Stekker: 'Stekker', 'Mix 1:1': 'mix 1:1', 'Mix 3:1': 'mix 3:1', [REPEAT]: 'repeat',
};

const overview = (all, months) => {
  const inPeriod = (day) => months.includes(day.slice(0, 7));
  const rows = [];
  const better = [];
  const mixed = [];
  const useless = [];
  const skipped = [];
  all.forEach((data) => {
    const q = quality(data, 1, inPeriod);
    const loss = plannerLoss(data, inPeriod);
    if (Math.max(q.days, loss.n) < MIN_DAYS) {
      skipped.push(data.name);
      return;
    }
    const auto = chainsOf(data.name).find((c) => c.auto).first;
    const sources = Object.keys(loss.mean).filter((c) => c !== REPEAT);
    const lowest = (list) => [...list].sort((a, b) => loss.mean[a] - loss.mean[b])[0];
    const best = lowest(sources);
    const single = lowest(sources.filter((c) => !(c in MIXES)));
    const mix = lowest(sources.filter((c) => c in MIXES));
    const enough = loss.n >= 2 * MIN_DAYS;
    const show = (c) => `${SHORT[c]} ${loss.mean[c].toFixed(1)}`;
    const wins = (c) => enough && !!c && auto in loss.mean && loss.mean[auto] - loss.mean[c] > MARGIN_CT;
    if (wins(single)) better.push(`${data.name} (${show(single)}, automatic ${show(auto)})`);
    if (wins(mix) && loss.mean[mix] < loss.mean[single]) mixed.push(`${data.name} (${show(mix)}, automatic ${show(auto)})`);
    if (enough && REPEAT in loss.mean && loss.mean[best] > loss.mean[REPEAT]) useless.push(data.name);
    const spread = (p) => (q.rows.find((r) => r.Provider === p) || {})[SPREAD];
    rows.push({
      Zone: data.name,
      days: q.days,
      ...Object.fromEntries(ForecastSource.AUTO_ORDER.map((p) => [`${SHORT[p]} spread`, spread(p) || '-'])),
      plans: loss.n,
      ...Object.fromEntries([...ForecastSource.AUTO_ORDER, ...Object.keys(MIXES), REPEAT].map((c) => [`${SHORT[c]} loss`, c in loss.mean ? `${loss.mean[c].toFixed(1)}${c === auto ? '*' : ''}` : '-'])),
      best: best ? SHORT[best] : '-',
    });
  });
  return {
    rows, better, mixed, useless, skipped,
  };
};

function overviewText(all, months, title) {
  const o = overview(all, months);
  let out = `All zones ${title}\nspread: share of the real price difference used by picking the forecast's 4 cheapest and dearest hours, next day\n`;
  out += 'loss: ct per 48 h battery plan against a perfect forecast (battery and tariff as in NL); * = Automatic; repeat = no forecast, last known day again\n';
  out += 'EPF = energypriceforecast.eu, EF = energyforecast.de, EPF, EF and Stekker followed by EpexPredictor where it has the zone, else by the last known day\n';
  out += 'mix = weighted average of the first two sources of the zone in the order EPF, Epex, EF, Stekker; 3:1 = the first counts three times\n\n';
  out += table(o.rows);
  out += `\nAnother source is better than Automatic by more than ${MARGIN_CT} ct: ${o.better.join(', ') || 'none'}\n`;
  out += `A mix beats every single source, and Automatic by more than ${MARGIN_CT} ct: ${o.mixed.join(', ') || 'none'}\n`;
  out += `No source beats repeating the last day: ${o.useless.join(', ') || 'none'}\n`;
  if (o.skipped.length) out += `Fewer than ${MIN_DAYS} days: ${o.skipped.join(', ')}\n`;
  if (months.length > 1) {
    const rows = all.filter((d) => !o.skipped.includes(d.name)).map((data) => {
      const auto = chainsOf(data.name).find((c) => c.auto).first;
      return {
        Zone: data.name,
        ...Object.fromEntries(months.map((m) => {
          const l = plannerLoss(data, (day) => day.startsWith(m));
          return [m, auto in l.mean ? l.mean[auto].toFixed(1) : '-'];
        })),
      };
    });
    out += `\nLoss of Automatic per month\n${table(rows)}`;
  }
  return out;
}

function writeReports() {
  const dir = path.join(DATA, 'ALL', 'reports');
  const now = Date.now();
  const thisMonth = new Date(now - (2 * HOUR)).toISOString().slice(0, 7);
  const names = Object.keys(ZONES).filter((name) => snapTimes(name).length);
  const seen = new Set(names.flatMap((name) => snapTimes(name).map((ms) => new Date(ms).toISOString().slice(0, 7))));
  const due = [...seen].filter((m) => m >= ALL_FROM && m < thisMonth && !fs.existsSync(path.join(dir, `${m}.txt`))).sort();
  if (!due.length) return;
  const all = names.map(loadData);
  const monthEnd = Date.parse(`${thisMonth}-01T00:00:00Z`) - (2 * HOUR);
  const gaps = all.filter((d) => missingHours(Object.fromEntries([...d.act.keys()].map((ms) => [new Date(ms).toISOString(), 1])), monthEnd).length);
  if (gaps.length && now - monthEnd < GRACE_MS) {
    console.log(`reports wait for market prices: ${gaps.map((d) => d.name).join(', ')}`);
    return;
  }
  fs.mkdirSync(dir, { recursive: true });
  const months = [...seen].filter((m) => m < thisMonth).sort().slice(-YEAR_MONTHS);
  const span = `${months[0]} to ${months[months.length - 1]}`;
  all.forEach((data) => {
    const own = path.join(DATA, data.name, 'reports');
    const has = monthsOf(data).filter((m) => m < thisMonth);
    fs.mkdirSync(own, { recursive: true });
    due.filter((m) => has.includes(m)).forEach((m) => fs.writeFileSync(path.join(own, `${m}.txt`), compareText(data, [m], m)));
    const ownYear = has.slice(-YEAR_MONTHS);
    if (ownYear.length) fs.writeFileSync(path.join(own, 'year.txt'), compareText(data, ownYear, `${ownYear[0]} to ${ownYear[ownYear.length - 1]}`));
  });
  fs.writeFileSync(path.join(dir, 'year.txt'), overviewText(all, months, span));
  due.forEach((m) => fs.writeFileSync(path.join(dir, `${m}.txt`), overviewText(all, [m], m)));
  console.log(`report ${due.join(', ')}, ${all.length} zones`);
}

async function auto(zoneNames) {
  for (const name of zoneNames) {
    const { tz } = ZONES[name];
    const now = Date.now();
    const part = partOfDay(now, tz);
    const taken = snapTimes(name).some((ms) => localDay(ms, tz) === localDay(now, tz) && partOfDay(ms, tz) === part);
    if (part && !taken) {
      await collect([name]).catch((err) => console.log(`${name} failed: ${err.message}`));
      await pause(PAUSE_MS);
    }
  }
}

const isMain = require.main === module;
const [, , cmd, arg, arg2] = isMain ? process.argv : [];
if (cmd === 'collect') {
  collect(zonesOf(arg)).catch((err) => console.log(err));
} else if (cmd === 'auto') {
  auto(zonesOf(arg)).catch((err) => console.log(err));
} else if (cmd === 'reports') {
  writeReports();
} else if (cmd === 'compare') {
  const all = zonesOf(arg).filter((name) => snapTimes(name).length).map(loadData);
  const months = arg2 ? arg2.split(',') : [...new Set(all.flatMap(monthsOf))].sort().slice(-YEAR_MONTHS);
  if (arg === 'ALL') console.log(overviewText(all, months, months.join(', ')));
  else all.forEach((data) => console.log(compareText(data, months, months.join(', '))));
} else if (cmd === 'report') {
  report(arg || 'NL', Number(arg2) || 4);
} else if (isMain) {
  console.log('Usage: node test/tools/forecastCompare.js collect [NL,BE|ALL] | auto [ALL] | reports | compare [NL|ALL] [2026-12,2027-01] | report [NL] [hours]');
}

module.exports = { lossKey, sourceFiles };
