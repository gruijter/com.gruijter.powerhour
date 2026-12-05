# 🧺 Smart Appliance

**A smart dishwasher or dryer starts at the cheapest time once remote start is on.**
[← Overview](../README.md)

---

## What it does

- Sees when remote start is on (e.g. **Remote start allowed**).
- Plans the cheapest start in the next start window.
- **Time to start** fires at that moment. PbtH can also send the start command itself.
- The forecast shows only planned starts.
- Use and costs from a meter plug. Without one: learned from the grid meter after each program; until then estimated from **kWh per program**.

---

## Setup

1. **Add Device** → **Power by the Hour** → **Smart Appliance**.
2. Pick the appliance.
3. **Meter plug:** the likely plug is proposed. Or **No meter plug**.
4. Set the start windows, e.g. `07:00-16:00, 22:00-07:00`. Proposed from the plug's last 14 days.

- **PbtH starts it:** PbtH sends the start command. Off: your flow starts it on **Time to start**.
- No start windows: the cheapest start within 24 hours.
- Remote start off before the start: the plan is cancelled.

---

## Flow cards

Same as the [Power Monitor](./README.power.md#flow-cards) appliance cards: **Time to start**, program started/finished, plan or cancel a start.
