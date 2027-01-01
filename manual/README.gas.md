# 🛢️ Gas Monitor

**Gas use and costs, with the daily gas price.**
[← Overview](../README.md)

---

## What it does

- m³ and money per hour, day, calendar month and year. Contract year too, when it does not start on 1 January.
- Gas flow now, minimum and maximum (L/min).
- Daily market gas price, or a fixed tariff.
- Compares use with a year budget, spread by your local climate. Also per contract year, if you set its start date.

---

## Setup

🎬 [All your heating and cooling costs in one place (video)](https://www.youtube.com/watch?v=HyB7-OG3aw4&t=32s)

1. **Add Device** → **Power by the Hour** → **Gas Monitor**.
2. Pick your gas meter, e.g. a P1 meter with gas.
3. Pick the price. Done.

- **Price:** a tariff group with an Energy Price device, or **Fixed tariff**.
- **Virtual meter:** pair `VIRTUAL_VIA_FLOW`, send readings (m³) with **Send reading**.
- **Repair:** other source, device values, fixed costs, contract start, budget, fix totals. The device settings only show the values.
- **Tariff change from a date:** in Repair choose **From a date**; the new price starts at midnight on that date.

---

## Leak check

- Normal: the flow drops to 0 several times a day.
- **Minimum (day)** above 0 all day = gas kept flowing.
- Flow: at 23:55, *Minimum (day)* > 0 → notification.

---

## Flow cards

**Actions**
- Set fixed cost per hour, day or month
- Set fixed tariff
- Send reading (virtual meter)

---

## Widgets

**Energy** and **Energy flows** show gas too (setting **Show gas**).
