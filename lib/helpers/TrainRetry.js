/*
Copyright 2019 - 2026, Robin de Gruijter (gruijter@hotmail.com)

This file is part of com.gruijter.powerhour.

com.gruijter.powerhour is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

com.gruijter.powerhour is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU General Public License for more details.

You should have received a copy of the GNU General Public License
along with com.gruijter.powerhour.  If not, see <http://www.gnu.org/licenses/>.
*/

'use strict';

const TimeHelpers = require('./TimeHelpers');

const DELAYS_MIN = [2, 5, 15, 30, 60];
const DAILY_MAX_MS = 14 * 24 * 3600 * 1000;
const NIGHT_HOUR = 4;
const NIGHT_SLOTS = 8;

const cancel = (dev, key) => {
  if (!dev.trainRetries) return;
  (key ? [key] : Object.keys(dev.trainRetries)).forEach((k) => {
    if (dev.trainRetries[k]) dev.homey.clearTimeout(dev.trainRetries[k]);
    delete dev.trainRetries[k];
  });
};

const setTimer = (dev, key, ms, run) => {
  cancel(dev, key);
  if (!dev.trainRetries) dev.trainRetries = {};
  dev.trainRetries[key] = dev.homey.setTimeout(() => {
    delete dev.trainRetries[key];
    if (dev.isDestroyed) return;
    Promise.resolve(run()).catch((err) => dev.error(err));
  }, ms);
};

const schedule = (dev, key, attempt, run) => {
  cancel(dev, key);
  if (dev.isDestroyed) return false;
  const delayMin = DELAYS_MIN[attempt];
  if (!delayMin) {
    if (attempt === DELAYS_MIN.length) dev.log(`History for ${key} incomplete after ${attempt + 1} attempts`);
    return false;
  }
  dev.log(`History for ${key} incomplete, next attempt in ${delayMin} min`);
  setTimer(dev, key, delayMin * 60 * 1000, () => run(attempt + 1));
  return true;
};

const sinceKey = (key) => `${key}DailySince`;

const nightDelay = (timeZone) => {
  const now = TimeHelpers.toLocalDate(new Date(), timeZone);
  const at = new Date(now);
  at.setHours(NIGHT_HOUR, 0, 0, 0);
  if (at <= now) at.setDate(at.getDate() + 1);
  const minutes = Math.floor(Math.random() * NIGHT_SLOTS) * 15 + 4 + Math.random() * 8;
  return at - now + minutes * 60 * 1000;
};

const daily = async (dev, key, run) => {
  if (dev.isDestroyed) return false;
  let since = dev.getStoreValue(sinceKey(key));
  if (!since) {
    since = Date.now();
    await dev.setStoreValue(sinceKey(key), since);
  }
  if (Date.now() - since > DAILY_MAX_MS) {
    dev.log(`History for ${key} still incomplete after 14 days, giving up`);
    return false;
  }
  dev.log(`History for ${key} incomplete, next attempt tonight`);
  setTimer(dev, key, nightDelay(dev.timeZone), () => run(DELAYS_MIN.length + 1));
  return true;
};

const restart = async (dev, key) => {
  if (dev.getStoreValue(sinceKey(key))) await dev.unsetStoreValue(sinceKey(key));
};

const close = async (dev, key, openKey) => {
  cancel(dev, key);
  for (const k of [openKey, sinceKey(key)]) {
    if (dev.getStoreValue(k)) await dev.unsetStoreValue(k);
  }
};

const resume = async (dev, key, openKey, run) => {
  if (dev.isDestroyed || !dev.getStoreValue(openKey)) return;
  if (!dev.getStoreValue(sinceKey(key))) schedule(dev, key, 0, run);
  else if (!await daily(dev, key, run) && !dev.isDestroyed) await close(dev, key, openKey);
};

const rolled = async (dev, key, openKey, periods) => {
  const open = dev.getStoreValue(openKey);
  if (!Array.isArray(open)) return;
  const left = open.filter((p) => !periods[`new${p[0].toUpperCase()}${p.slice(1)}`]);
  if (!left.length) await close(dev, key, openKey);
  else if (left.length < open.length) await dev.setStoreValue(openKey, left);
};

const begin = (dev, key, fromScratch) => {
  if (!dev.scratchOpen) dev.scratchOpen = {};
  const scratch = fromScratch || !!dev.scratchOpen[key];
  dev.scratchOpen[key] = false;
  cancel(dev, key);
  return scratch;
};

const busy = (dev, key, fromScratch) => {
  if (!dev.scratchOpen) dev.scratchOpen = {};
  if (fromScratch) dev.scratchOpen[key] = true;
};

const finish = (dev, key, {
  attempt, scratch, failed, trained,
}, run) => {
  const queued = !scratch && dev.scratchOpen[key];
  const again = queued || (failed && (scratch || !trained));
  const next = scratch || queued;
  dev.scratchOpen[key] = again ? schedule(dev, key, queued ? 0 : attempt, (n) => run(next, n)) && next : false;
};

module.exports = {
  DELAYS_MIN, DAILY_MAX_MS, cancel, schedule, daily, restart, close, resume, rolled, begin, busy, finish,
};
