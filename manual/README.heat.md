# ♨️ District Heating Monitor

**District heating use and costs.**
[← Overview](../README.md)

---

## What it does

- kWh and money per hour, day, calendar month and year. Contract year too, when it does not start on 1 January.
- Heat power now, minimum and maximum (W).
- Fixed tariff per unit of your meter (kWh, MWh or GJ), plus fixed costs per hour, day or month.
- Compares use with a year budget.

---

## Setup

1. **Add Device** → **Power by the Hour** → **District Heating Monitor**.
2. Pick your heat meter.
3. Check the unit of your meter, enter the price per that unit. Done.

- **Unit:** use and money are shown in kWh. Readings and the price in GJ or MWh are converted (1 GJ = 277.8 kWh).
- **Meter per day:** some apps only give the use of today. Tick **Has daily reset**.
- **Virtual meter:** pair `VIRTUAL_VIA_FLOW`, send readings with **Send reading**.
- **Water through the meter:** if you pay per m³ too, add a **Water Monitor** on the same device.
- **Repair:** other source, unit, fixed costs, contract start, budget, fix totals.

---

## Flow cards

**Actions**
- Set fixed cost per hour, day or month
- Set fixed tariff
- Send reading (virtual meter)

---

## Widgets

**Energy** and **Flows** show heat next to gas, both into Climate (setting **Show heat**).
