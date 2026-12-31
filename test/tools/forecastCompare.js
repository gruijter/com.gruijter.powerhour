/* eslint-disable no-console */

'use strict';

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const EpexPredictor = require(path.join(ROOT, 'lib/providers/EpexPredictor'));
const EnergyPriceForecast = require(path.join(ROOT, 'lib/providers/EnergyPriceForecast'));
const EnergyForecast = require(path.join(ROOT, 'lib/providers/EnergyForecast'));
const Stekker = require(path.join(ROOT, 'lib/providers/Stekker'));
const EntsoeGruijter = require(path.join(ROOT, 'lib/providers/EntsoeGruijter'));
const Nordpool = require(path.join(ROOT, 'lib/providers/Nordpool'));
const LightPlanner = require(path.join(ROOT, 'lib/strategies/LightPlanner'));
const PriceProvider = require(path.join(ROOT, 'lib/providers/PriceProvider'));

const DATA = process.env.PBTH_FORECAST_DATA || path.join(ROOT, 'test', 'zzz_forecasts');
const ZONES = {
  NL: { eic: '10YNL----------L', tz: 'Europe/Amsterdam' },
  BE: { eic: '10YBE----------2', tz: 'Europe/Brussels' },
  DE: { eic: '10Y1001A1001A82H', tz: 'Europe/Berlin' },
  FR: { eic: '10YFR-RTE------C', tz: 'Europe/Paris' },
  AT: { eic: '10YAT-APG------L', tz: 'Europe/Vienna' },
  DK1: { eic: '10YDK-1--------W', tz: 'Europe/Copenhagen' },
  SE3: { eic: '10Y1001A1001A46L', tz: 'Europe/Stockholm' },
};
const PROVIDERS = {
  EpexPredictor, EnergyPriceForecast, EnergyForecast, Stekker,
};
const HOUR = 3600000;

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
  if (!missing.length) return;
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
    if (!Object.values(snap.forecasts).some((f) => Array.isArray(f) && f.length)) {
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

const CHAINS = {
  'EnergyPriceForecast + Epex (automatic)': ['EnergyPriceForecast', 'EpexPredictor'],
  EpexPredictor: ['EpexPredictor'],
  'EnergyForecast + Epex': ['EnergyForecast', 'EpexPredictor'],
  'Stekker + Epex': ['Stekker', 'EpexPredictor'],
};
const EXTREME_HOURS = 4;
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
      f: Object.fromEntries(Object.entries(s.forecasts).filter(([, f]) => Array.isArray(f) && f.length)
        .map(([p, f]) => [p, new Map(f.map(([t, v]) => [Date.parse(t), v]))])),
    }));
  return { act, snaps, tz: ZONES[name].tz };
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
  const names = Object.keys(PROVIDERS).filter((p) => samples.filter((x) => x.names.includes(p)).length >= samples.length / 2 && samples.length);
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
      'price spread used': `${Math.round((100 * sum(0)) / sum(1))}%`,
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

const plannerLoss = (data, inPeriod) => {
  const hourOf = new Intl.DateTimeFormat('en-GB', { timeZone: data.tz, hour: '2-digit', hourCycle: 'h23' });
  const loadW = (ms) => {
    const h = Number(hourOf.format(new Date(ms)));
    if (h >= 17 && h < 22) return 500;
    return h >= 8 ? 450 : 280;
  };
  const loss = Object.fromEntries(Object.keys(CHAINS).map((c) => [c, []]));
  data.snaps.forEach((s) => {
    const t0 = Math.floor(s.tm / HOUR) * HOUR;
    const times = Array.from({ length: PLAN_HOURS }, (_, i) => t0 + (i * HOUR));
    const known = Math.round((s.known - t0) / HOUR);
    if (!inPeriod(localDay(s.tm, data.tz)) || known <= 0 || known >= 40 || times.some((ms) => !data.act.has(ms))) return;
    const real = times.map((ms) => data.act.get(ms));
    const views = Object.entries(CHAINS).map(([c, chain]) => [c, times.map((ms, i) => {
      if (i < known) return real[i];
      const p = chain.find((n) => s.f[n] && s.f[n].has(ms));
      return p && s.f[chain[0]] ? s.f[p].get(ms) : null;
    })]);
    if (views.some(([, v]) => v.includes(null))) return;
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
    views.forEach(([c, v]) => loss[c].push((total(v) - best) * 100));
  });
  return loss;
};

const monthsOf = ({ act, tz }) => [...new Set([...act.keys()].sort((a, b) => a - b).map((ms) => localDay(ms, tz).slice(0, 7)))];

const table = (rows) => {
  if (!rows.length) return '  no data\n';
  const cols = Object.keys(rows[0]);
  const width = cols.map((c) => Math.max(c.length, ...rows.map((r) => String(r[c]).length)));
  const line = (cells) => `  ${cells.map((v, i) => String(v).padEnd(width[i])).join('  ')}\n`;
  return line(cols) + rows.map((r) => line(cols.map((c) => r[c]))).join('');
};

function compareText(name, months, title) {
  const data = loadData(name);
  const inPeriod = (day) => months.includes(day.slice(0, 7));
  let out = `${name} ${title}\nError in ct/kWh, market price; (bias: + is too high)\n`;
  [1, 2].forEach((lead) => {
    const q = quality(data, lead, inPeriod);
    out += `\n${lead === 1 ? 'Next day' : 'Day after'}, same ${q.days} days\n${table(q.rows)}`;
  });
  const loss = plannerLoss(data, inPeriod);
  const n = loss.EpexPredictor.length;
  out += `\nBattery planner: ct lost per 48 h plan against a perfect forecast, ${n} plans\n`;
  out += table(n ? Object.entries(loss).map(([c, l]) => ({ Source: c, mean: mean(l).toFixed(1), worst: Math.max(...l).toFixed(0) })) : []);
  if (months.length > 1) {
    const rows = months.map((m) => {
      const inMonth = (day) => day.startsWith(m);
      const q = quality(data, 1, inMonth);
      const l = plannerLoss(data, inMonth);
      return {
        Month: m,
        days: q.days,
        ...Object.fromEntries(Object.keys(PROVIDERS).map((p) => [`${p} spread`, (q.rows.find((r) => r.Provider === p) || {})['price spread used'] || '-'])),
        plans: l.EpexPredictor.length,
        'loss automatic': l.EpexPredictor.length ? mean(Object.values(l)[0]).toFixed(1) : '-',
        'loss Epex': l.EpexPredictor.length ? mean(l.EpexPredictor).toFixed(1) : '-',
      };
    });
    out += `\nPer month\n${table(rows)}`;
  }
  return out;
}

const YEAR_MONTHS = 12;

function writeReports(name) {
  const dir = path.join(DATA, name, 'reports');
  const data = loadData(name);
  const thisMonth = localDay(Date.now(), data.tz).slice(0, 7);
  const done = monthsOf(data).filter((m) => m < thisMonth);
  const due = done.filter((m) => !fs.existsSync(path.join(dir, `${m}.txt`)));
  if (!due.length) return;
  const nowMs = Date.now();
  if (missingHours(Object.fromEntries([...data.act.keys()].map((ms) => [new Date(ms).toISOString(), 1])), nowMs).length) return;
  fs.mkdirSync(dir, { recursive: true });
  due.forEach((m) => fs.writeFileSync(path.join(dir, `${m}.txt`), compareText(name, [m], m)));
  const year = done.slice(-YEAR_MONTHS);
  fs.writeFileSync(path.join(dir, 'year.txt'), compareText(name, year, `${year[0]} to ${year[year.length - 1]}`));
  console.log(`${name} report ${due.join(', ')}`);
  execFile('notify-send', ['Power by the Hour', `Nieuwe vergelijking van prijsvoorspellers: ${due.join(', ')}`], {
    env: { ...process.env, DBUS_SESSION_BUS_ADDRESS: `unix:path=/run/user/${process.getuid()}/bus` },
  }, () => {});
}

const partOfDay = (ms, tz) => {
  const h = Number(new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', hourCycle: 'h23' }).format(new Date(ms)));
  if (h >= 8 && h < 13) return 'morning';
  return h >= 15 ? 'evening' : null;
};

async function auto(zoneNames) {
  for (const name of zoneNames) {
    const { tz } = ZONES[name];
    const now = Date.now();
    const part = partOfDay(now, tz);
    const taken = loadData(name).snaps.some((s) => localDay(s.tm, tz) === localDay(now, tz) && partOfDay(s.tm, tz) === part);
    if (part && !taken) {
      await collect([name]);
    }
  }
}

const [, , cmd, arg, arg2] = process.argv;
if (cmd === 'collect') {
  collect((arg || 'NL').split(',')).catch((err) => console.log(err));
} else if (cmd === 'auto') {
  auto((arg || 'NL').split(',')).catch((err) => console.log(err));
} else if (cmd === 'reports') {
  (arg || 'NL').split(',').forEach(writeReports);
} else if (cmd === 'compare') {
  const months = arg2 ? arg2.split(',') : monthsOf(loadData(arg || 'NL')).slice(-YEAR_MONTHS);
  console.log(compareText(arg || 'NL', months, months.join(', ')));
} else if (cmd === 'report') {
  report(arg || 'NL', Number(arg2) || 4);
} else {
  console.log('Usage: node test/tools/forecastCompare.js collect [NL,BE] | auto [NL] | reports [NL] | compare [NL] [2026-12,2027-01] | report [NL] [hours]');
}
