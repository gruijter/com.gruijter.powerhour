# ☀️ Solar Monitor

**Measures your solar production and forecasts it, fully self-learning.**
[← Overview](../README.md)

---

## What it does

- Forecasts your production, in 15-minute steps, for today and tomorrow.
- **Fully self-learning:** no orientation, tilt or panel data needed.
- Learns shade, orientation and inverter limit from what your panels really did.
- Corrects today's forecast during the day.
- Production, money and own use per hour, day, calendar month and year.
- Detects curtailment, and limits the panels as a last resort.
- Feeds the battery, EV and grid planners.

---

## Setup

1. **Add Device** → **Power by the Hour** → **Solar Monitor**.
2. Pick your inverter, or the meter or plug of your panels.
3. Fill in **Peak power (W)** and pick the price. Done.

- Location: from your Homey.
- Totals and the forecast are restored from Homey Insights at pairing.
- Year budget: estimated from peak power; change it via repair.
- **Repair:** other source, device values, budget, settings. The device settings only show the values.
- **Virtual meter:** pair `VIRTUAL_VIA_FLOW`, send readings with **Send reading**. Only a virtual meter shows up in Homey Energy; others would count twice.

---

## How the forecast works

- **Weather:** solar radiation forecast for your location (Open-Meteo).
- **Learning:** measured production vs. radiation, per time of day. Shade and orientation show up by themselves.
- **Keeps learning:** every day, from new data.
- **Intraday:** today's forecast follows how the day really goes.
- **Training status** (settings): how far the learning is.
- **Retrain solar forecast** (maintenance): start again from Insights.

---

## Key settings

- **Peak Power (W):** the real AC maximum: the lower of inverter AC and panel Wp. 0 = estimate (works, but less precise).
- **Use Watt as source:** only without a kWh meter.
- **Has daily reset:** the source meter resets at midnight.

---

## Own use & curtailment

- **Own usage:** share of the production used at home. Needs the grid power.
- **Curtailment active:** the inverter is limited; the forecaster does not learn then.

**Limit solar panels** (setup, repair): last resort, after the batteries and the car.
- **Import price below 0:** panels off; you earn on import.
- **Export price below 0:** the panels cover your own use plus a small export margin (*Export at a negative price* in the Grid Monitor, default 200 W). The margin prevents brief import, and batteries and the car charge from it.
- **Export above the main fuse or the max. export:** limited to it (needs the Grid Monitor).
- **Automatic:** via the inverter's power limit, else on/off (e.g. the plug of your panels).
- **Via flow:** you limit them yourself with the trigger *Solar limit changed*.
- Back to full power when it is no longer needed, and when the app stops.

---

## Flow cards

**Triggers**
- Solar forecast for today / tomorrow / next hours updated
- Solar production becomes one of the top N hours of today
- Yield between two times is less than … kWh (empty start: now)
- Solar curtailment detected / ended
- Solar limit changed (max. power, limited, reason)

**Conditions**
- Expected yield for today / tomorrow / next hours is less / more than … kWh
- Solar production is / isn't one of the top N hours of today
- Yield between two times is less / more than … kWh (empty start: now)
- Solar curtailment is / isn't active

**Actions**
- Provide solar forecast JSON
- Set curtailment
- Set fixed tariff or fixed export tariff
- Send reading (virtual meter)

Times: `07:30`, `7.5`, or a tag.

---

## Forecast looks wrong?

1. Run **Export diagnostics data** (maintenance).
2. Send a **Diagnostics Report** of the app.
3. Mention the panel orientation and what looked wrong.

---

## Widget

**Solar:** forecast and measured per 15 min for yesterday, today and tomorrow; yield, own use and value per 4 weeks and year.
