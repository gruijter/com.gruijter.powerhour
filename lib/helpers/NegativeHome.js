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

const QUARTER_MS = 15 * 60 * 1000;
const LIMIT_W = -150;
const MIN_COVER_MS = 10 * 60 * 1000;
const MAX_STEP_MS = 60 * 1000;
const MIN_QUARTERS = 8;
const DAYS = 3;
const DAY_MS = 24 * 3600 * 1000;

const dayKey = (ms, timeZone) => new Date(ms).toLocaleDateString('en-CA', { timeZone });

class NegativeHome {
  constructor(state, timeZone) {
    const s = state && typeof state === 'object' ? state : {};
    this.timeZone = timeZone;
    this.day = typeof s.day === 'string' ? s.day : null;
    this.neg = Number(s.neg) || 0;
    this.bad = Number(s.bad) || 0;
    this.quarter = null;
  }

  state() {
    return { day: this.day, neg: this.neg, bad: this.bad };
  }

  warned() {
    return this.bad >= DAYS;
  }

  closeQuarter() {
    const q = this.quarter;
    if (q && q.cover >= MIN_COVER_MS && q.wms / q.cover < LIMIT_W) this.neg += 1;
    this.quarter = null;
  }

  add(now, homeW) {
    let dayClosed = false;
    const index = Math.floor(now / QUARTER_MS);
    if (this.quarter && this.quarter.index !== index) this.closeQuarter();
    const day = dayKey(now, this.timeZone);
    if (this.day !== day) {
      if (this.day) {
        const gap = Date.parse(day) - Date.parse(this.day);
        this.bad = gap === DAY_MS && this.neg >= MIN_QUARTERS ? this.bad + 1 : 0;
        dayClosed = true;
      }
      this.day = day;
      this.neg = 0;
    }
    if (!this.quarter) {
      this.quarter = {
        index, last: now, cover: 0, wms: 0,
      };
    }
    const dt = now - this.quarter.last;
    if (dt > 0 && dt <= MAX_STEP_MS && Number.isFinite(homeW)) {
      this.quarter.cover += dt;
      this.quarter.wms += homeW * dt;
    }
    this.quarter.last = now;
    return dayClosed;
  }
}

module.exports = NegativeHome;
module.exports.LIMIT_W = LIMIT_W;
