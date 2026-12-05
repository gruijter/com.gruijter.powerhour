# ⚡ Power Monitor

**Use and costs per appliance or sub-meter, and the cheapest start for your washing machine.**
[← Overview](../README.md)

---

## What it does

- kWh and money per hour, day, calendar month and year.
- Any meter: smart plug, energy monitor, heat pump, sub-meter.
- Shows always-on (standby) power.
- Learns appliance programs and finds the cheapest start per start window.
- Compares use with a year budget.

---

## Setup

1. **Add Device** → **Power by the Hour** → **Power Monitor**.
2. Pick the device. Likely ones first.
3. **What is connected?** Proposed from the last 14 days. Pick the price. Done.

- **Use Watt as source:** only without a kWh meter.
- **Has daily reset:** the meter resets at midnight.
- **Homey Energy totals:** pair `HOMEY_ENERGY_SMARTMETERS`, `_SOLARPANELS` or `_DEVICES`.
- **Virtual meter:** pair `VIRTUAL_VIA_FLOW`, send readings with **Send reading**. Only a virtual meter shows up in Homey Energy; others would count twice.
- **Repair:** other source, device values, mode, fixed costs, budget, fix totals. The device settings only show the values.

---

## Always-on power

- Minimum power per day, month and year = what is always on.
- Every 10 W always on ≈ 90 kWh per year.

---

## What is connected?

- **Just measure use:** TV, fridge, desk.
- **Appliance with programs, I start it myself:** washing machine, dryer. Forecast from your habits. **Time to start** gives advice, e.g. to WhatsApp or a speaker. Not using it today or tomorrow? Set **Start today** / **Start tomorrow** to Not used.
- **Appliance with programs, a flow starts it:** e.g. a dishwasher via its app. **Time to start** starts it; the forecast uses only these starts and the planned flow start.
- **Heating or cooling:** heat pump, airco. Widgets show it as **Climate**.

**Start windows**, e.g. `07:00-12:00, 18:00-23:00`: **Time to start** fires once per window, at the cheapest start. Not if the program already ran in that window.
- **Next start** shows the coming start.
- **Learned program** (settings): runs, energy, duration, starts per week.

---

## Flow cards

**Triggers**
- The power changed
- Program started / finished
- Time to start

**Actions**
- Plan cheapest start between two times, or at a time: for a day that differs
- Cancel planned program
- Set fixed cost per hour, day or month
- Set fixed tariff or fixed export tariff
- Send reading (virtual meter)

Times: `07:30`, `7.5`, or a tag.
