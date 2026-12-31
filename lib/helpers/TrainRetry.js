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

const DELAYS_MIN = [2, 5, 15, 30, 60];

const cancel = (dev, key) => {
  if (!dev.trainRetries) return;
  (key ? [key] : Object.keys(dev.trainRetries)).forEach((k) => {
    if (dev.trainRetries[k]) dev.homey.clearTimeout(dev.trainRetries[k]);
    delete dev.trainRetries[k];
  });
};

const schedule = (dev, key, attempt, run) => {
  cancel(dev, key);
  if (dev.isDestroyed) return false;
  const delayMin = DELAYS_MIN[attempt];
  if (!delayMin) {
    dev.log(`History for ${key} incomplete after ${attempt + 1} attempts, giving up for now`);
    return false;
  }
  dev.log(`History for ${key} incomplete, next attempt in ${delayMin} min`);
  if (!dev.trainRetries) dev.trainRetries = {};
  dev.trainRetries[key] = dev.homey.setTimeout(() => {
    delete dev.trainRetries[key];
    if (dev.isDestroyed) return;
    Promise.resolve(run(attempt + 1)).catch((err) => dev.error(err));
  }, delayMin * 60 * 1000);
  return true;
};

module.exports = { DELAYS_MIN, cancel, schedule };
