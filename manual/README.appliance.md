# 🧺 Smart Appliance

**A smart washer, dryer or dishwasher starts at the cheapest time once remote start is on.**
[← Overview](../README.md)

---

## What it does

- Sees when remote start is on (e.g. **Remote start allowed**).
- Plans the cheapest start so the program is ready in time.
- **Time to start** fires at that moment. Homey can also send the start command itself.
- The forecast shows only planned starts.
- Use and costs from a meter plug. Without one: learned from the grid meter after each program; until then estimated from **kWh per program**.
- Without a meter plug, Homey only sees a program when the appliance reports that it runs. If it doesn't, the device shows a warning.
- A program ends as soon as the appliance reports it is done.

---

## Setup

🎬 [Power Monitor and Smart Appliance: cheapest start (video)](https://www.youtube.com/watch?v=zUnIGhVj0so)

1. **Add Device** → **Power by the Hour** → **Smart Appliance**.
2. Pick the appliance.
3. **Meter plug:** the likely plug is proposed. Or **No meter plug**.
4. **Ready by**: times, e.g. `09:45, 15:45`. The program is ready before the first time that is still possible.

- **Start the appliance:** Homey sends the start command. Off: your flow starts it on **Time to start**.
- No times: ready within **Plan within (hours)** after remote start is on (default 12, change via Repair).
- Remote start off before the start: the plan is cancelled.
- **Repair:** choose another appliance or meter plug. Homey then learns the program again.

---

## Flow cards

Same as the [Power Monitor](./README.power.md#flow-cards) appliance cards: **Time to start**, program started/finished, plan or cancel a start.
Also: set fixed cost per hour, day or month; set fixed tariff or fixed export tariff.

**Retrain appliance forecast** (maintenance): start learning again.
