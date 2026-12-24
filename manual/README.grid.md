# 🔌 Grid Monitor

**Your main meter: import, export, home load, peaks and load forecast.**
[← Overview](../README.md)

---

## What it does

- Import, export and net: kWh and money per hour, day, calendar month and year. Contract year too, when it does not start on 1 January.
- Prices import and export the way your supplier bills (with or without netting).
- Calculates your real home load.
- Tracks capacity tariff peaks, live.
- Learns and forecasts your home load.
- Gives the fuse and peak limits to the battery and EV planners.

---

## Setup

🎬 [Get started in 3 steps (video)](https://www.youtube.com/watch?v=n6_grpBxgxU&t=36s)

1. **Add Device** → **Power by the Hour** → **Grid Monitor**.
2. Pick your P1 meter or main meter.
3. Pick the price (in Belgium, Norway and Sweden also the capacity tariff). Done.

- Source: a cumulative main meter in Homey Energy. Only a signed power? Tick **Use Watt as source**.
- Totals and the load forecast are restored from Homey Insights at pairing.
- **Repair:** new meter (totals stay correct), device values, fixed costs, contract start, grid connection, peak settings, budget, fix totals. The device settings only show the values.
- **Tariff change from a date:** in Repair choose **From a date**; the new price starts at midnight on that date.
- **Virtual meter:** pair `VIRTUAL_VIA_FLOW`, send readings with **Send reading**.

---

## Prices & netting

**Price settlement scheme:**
| Scheme | What it does |
|---|---|
| **Per direction (continuous)** (default) | Import and export each at their own price. |
| **Continuous net** | Everything netted, then priced (netting). |
| **Block settlement** | Netted per block of 15–60 min, then priced. |

- **Price:** a tariff group with an Energy Price device, or **Fixed tariff**.
- **Fixed costs** per hour, day and month.
- **Contract starts on:** gives extra totals per contract year.
- **Energy tax back on battery export (NL):** on in the Energy Price device. Per month: refund = min(loss factor × battery export, grid charge), counted per 15 min. It lowers the import money; extra fields show the refund.

---

## Home load

`Home = Grid + Solar − Battery charging − EV charging`
- Solar, battery and EV from the Power by the Hour devices.
- Shown apart: home, solar, battery and EV power.

---

## Capacity tariff & fuse

- **Grid connection:** phases, main fuse, voltage, fuse margin.
- **Per phase:** with a 3-phase meter each phase is guarded. A notice when the phase setting does not match the meter.
- **Max. import (W):** contracted power, never exceeded.
- **Limit export / Max. export (W):** never export more, e.g. when your grid operator requires it (0 = no export). Batteries and solar panels follow it.
- **Export at a negative price (W):** margin when solar panels are limited (default 200 W).
- **Export above the fuse:** the Solar Monitor limits the panels, with **Limit solar panels** on.
- **Fuse log:** seconds above the fuse limit today; in the settings the last time, the response and the last 30 days.
- **Presets:** Flanders, Norway, Sweden, or custom.
- **Custom:** interval (15/30/60 min), billed peak (highest, average or N-th), counting hours and months, price per kW or steps.
- **Live:** peak per day, month and year; projected peak and headroom now.

---

## Home load forecast

- Learns your week in 15-minute steps; keeps learning.
- **Net forecast:** home load − solar + planned EV charging.
- **Net incl. battery plan:** plus the battery plan.
- Appliances with a forecast add their expected runs.
- **Extra load** (flow): a known load, e.g. legionella run, without learning it.
- **Forecast accuracy** in the settings.
- **Retrain home load forecast** (maintenance): start again.

---

## Flow cards

**Triggers**
- Home load forecast updated (JSON tokens)
- Projected peak exceeds billing level

**Conditions**
- Peak headroom is / isn't below … W

**Actions**
- Provide home load forecast JSON
- Extra load … W today/tomorrow at … for … min (0 W: remove)
- Set fixed tariff or fixed export tariff
- Set fixed cost per hour, day or month
- Send reading (virtual meter)

---

## Widgets

- **Grid:** import and export per day, 4 weeks and year; expected for today.
- **Energy** and **Energy flows:** where your energy comes from and goes.
