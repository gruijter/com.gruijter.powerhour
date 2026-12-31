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

const cancel = (dev) => {
  if (dev.trainRetryTimeout) dev.homey.clearTimeout(dev.trainRetryTimeout);
  dev.trainRetryTimeout = null;
};

const schedule = (dev, attempt, run) => {
  cancel(dev);
  if (dev.isDestroyed) return false;
  const delayMin = DELAYS_MIN[attempt];
  if (!delayMin) {
    dev.log(`Training history incomplete after ${attempt + 1} attempts, next try tonight`);
    return false;
  }
  dev.log(`Training history incomplete, next attempt in ${delayMin} min`);
  dev.trainRetryTimeout = dev.homey.setTimeout(() => {
    dev.trainRetryTimeout = null;
    if (dev.isDestroyed) return;
    Promise.resolve(run(attempt + 1)).catch((err) => dev.error(err));
  }, delayMin * 60 * 1000);
  return true;
};

module.exports = { DELAYS_MIN, cancel, schedule };
