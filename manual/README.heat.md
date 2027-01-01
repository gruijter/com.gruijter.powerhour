# ♨️ District Heating Monitor

**District heating use and costs.**
[← Overview](../README.md)

---

## What it does

- kWh and money per hour, day, calendar month and year. Contract year too, when it does not start on 1 January.
- Heat power now, minimum and maximum (W).
- Fixed tariff per unit of your meter (kWh, MWh or GJ), plus fixed costs per hour, day or month.
- Compares use with a year budget. Also per contract year, if you set its start date.

---

## Setup

🎬 [All your heating and cooling costs in one place (video)](https://www.youtube.com/watch?v=HyB7-OG3aw4&t=49s)

1. **Add Device** → **Power by the Hour** → **District Heating Monitor**.
2. Pick your heat meter.
3. Check the unit of your meter, enter the price per that unit. Done.

- **Unit:** use and money are shown in kWh. Readings and the price in GJ or MWh are converted (1 GJ = 277.8 kWh).
- **Meter per day:** some apps only give the use of today. Tick **Has daily reset**.
- **Virtual meter:** pair `VIRTUAL_VIA_FLOW`, send readings with **Send reading**.
- **Water volume (m³):** picked up from the meter if it has one. Pay per m³ too? Set the price per m³ in **Repair**.
- **Yearly fee:** enter it as fixed monthly costs (÷ 12) in **Repair** → **Fixed costs**.
- **Repair:** other source, unit, price per m³, fixed costs, contract start, budget, fix totals.
- **Tariff change from a date:** in Repair choose **From a date**; the new price starts at midnight on that date.

---

## Flow cards

**Actions**
- Set fixed cost per hour, day or month
- Set fixed tariff
- Send water volume (virtual device)
- Send reading (virtual meter)

---

## Widgets

**Energy** and **Energy flows** show heat next to gas, both into Climate (setting **Show district heating**).
