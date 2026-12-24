# ⚡ Power Monitor

**Use and costs per appliance or sub-meter, and the cheapest start for your washing machine.**
[← Overview](../README.md)

---

## What it does

- kWh and money per hour, day, calendar month and year.
- Any meter: smart plug, energy monitor, heat pump, sub-meter.
- Shows always-on (standby) power.
- Learns appliance programs and finds the cheapest start to be ready on time.
- Compares use with a year budget.

---

## Setup

🎬 [Power Monitor and Smart Appliance: cheapest start (video)](https://www.youtube.com/watch?v=zUnIGhVj0so)

1. **Add Device** → **Power by the Hour** → **Power Monitor**.
2. Pick the device. Likely ones first.
3. **What does this appliance do?** Proposed from the last 14 days. Pick the price. Done.

- **Use Watt as source:** only without a kWh meter.
- **Has daily reset:** the meter resets at midnight.
- **Homey Energy totals:** pair `HOMEY_ENERGY_SMARTMETERS`, `_SOLARPANELS` or `_DEVICES`.
- **Virtual meter:** pair `VIRTUAL_VIA_FLOW`, send readings with **Send reading**. Only a virtual meter shows up in Homey Energy; others would count twice.
- **Repair:** other source, device values, appliance choice, fixed costs, budget, fix totals. The device settings only show the values.

---

## Always-on power

- Minimum power per day, month and year = what is always on.
- Every 10 W always on ≈ 90 kWh per year.

---

## What does this appliance do?

- **Just measure:** TV, fridge, desk.
- **Programs, I start them:** washing machine, dryer. Forecast from your habits. **Time to start** gives advice, e.g. to WhatsApp or a speaker. Not using it today or tomorrow? Set **Start today** / **Start tomorrow** to Not used.
- A smart appliance that Homey or a flow starts (washer, dryer, dishwasher via its app): add it as [Smart Appliance](./README.appliance.md).
- **Heating or cooling:** heat pump, airco. Widgets show it as **Climate**. 🎬 [All heating and cooling costs in one place (video)](https://www.youtube.com/watch?v=HyB7-OG3aw4&t=67s)

**Ready by**, e.g. `07:00, 18:00`: **Time to start** fires once per time each day, at the cheapest start that finishes before it. **Plan within (hours)** (default 12): the start is at most that long before the time. Not if the program already ran.
- **Next start** shows the coming start.
- **Learned program** (settings): runs, energy, duration, starts per week.
- **Retrain appliance forecast** (maintenance): start learning again.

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
