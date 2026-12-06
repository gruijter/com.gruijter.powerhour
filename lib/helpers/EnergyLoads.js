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

const MAX_DEPTH = 6;

const liveLoadW = async (api, skip = new Set()) => {
  let w = 0;
  const ids = new Set();
  const seen = new Set();
  const walk = async (zone, depth) => {
    if (depth > MAX_DEPTH || seen.has(zone || '')) return;
    seen.add(zone || '');
    const report = await api.energy.getLiveReport(zone ? { zone } : {});
    if (!report) throw Error('No Energy live report');
    for (const item of report.items || []) {
      if (item.type === 'zone') {
        // eslint-disable-next-line no-await-in-loop
        await walk(item.id, depth + 1);
      } else if (item.type === 'device' && !item.isHomeBattery && !item.isEVCharger) {
        ids.add(item.id);
        if (!skip.has(item.id)) w += Math.max(0, Number(item.values && item.values.W) || 0);
      }
    }
  };
  await walk(null, 0);
  return { w, ids };
};

module.exports = { liveLoadW };
