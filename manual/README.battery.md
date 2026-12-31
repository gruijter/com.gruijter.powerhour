# 🔋 Smart Battery

**Plans and controls your home battery: lowest costs, most self-consumption.**
The heart of the EMS. [← Overview](../README.md)

---

## What it does

- Plans charge and discharge per price period (15 or 60 min), on prices, solar and home load.
- Controls the battery itself, or hands the plan to your flows.
- One plan for several batteries, any brand. Wear is spread evenly over them.
- Protects the main fuse and limits capacity peaks.
- Learns capacity, losses and taper by itself.

---

## Setup

🎬 [Set up your battery and pick the right mode (video)](https://www.youtube.com/watch?v=QOYNOrjlG74)

1. **Add Device** → **Power by the Hour** → **Smart Battery**.
2. Pick your battery.
3. Check capacity and max. charge/discharge power (proposed from Insights). Done.

- Works with any battery that shows a SoC and a power in Homey. No kWh meters? Energy is then counted from the power.
- Built-in control needs a power setpoint (e.g. `target_power`). Without one, the app cannot control the battery: use flows. With another one, pick it in **Repair > Control**.
- **Repair:** other battery or capabilities, wear and profit, grid limits, forget learned values. The device settings only show the values.
- A battery that already has a device is not listed again.

---

## Modes

| Mode | What it does |
|---|---|
| **Smart** | Follows the plan: lowest total cost. |
| **Solar self-use** | Stores all surplus solar, no battery export. With **Cheap top-up from the grid** (Repair, on for new batteries) it also charges in cheap hours to cover expensive ones; off: never charges from the grid. |
| **Force save up** | No discharging. Solar surplus may charge. |
| **Force grid target** | Keeps the grid at the grid target (W). 0: zero on the meter (XOM). |
| **Force rest** | 0 W. |
| **Force charge / discharge** | Full power, also from or to the grid. |
| **Battery decides** | Leaves the group, follows its own app. |

- Set by tile or flow, for a number of minutes or until changed. A new mode replans at once.
- Charts, widgets and the grid forecast show what the chosen mode will do, until it ends.
- **Split between batteries** (Repair, with more than one battery): **Max efficiency** (default) mostly uses one battery at a time. **Balanced** keeps the charge levels within about 20 %. **All together** uses all batteries at once: most power, a bit more loss.
- **Action** tile: Grid target, Save up, Rest, Charge, Discharge, Refill reserve, Calibrate, No control.

---

## How Smart works

🎬 [How the Smart Battery thinks (video)](https://www.youtube.com/watch?v=e8TOrBe5vFs)

**When:** every 15 minutes, on new prices, and when the SoC drifts from the plan.

**Looks ahead:** as far as prices are known (with AI price forecast: further).

**Per price period (15 or 60 min) it picks:** charge, discharge, save up, rest, or grid target.

**It chooses the cheapest total over the whole period:**
- **Grid charge:** only when a later price pays the losses, wear and minimum profit.
- **Solar surplus:** stored when using it later beats exporting it now. Else exported. Export price below 0 and panels that can be limited: the surplus counts as 0.
- **Discharge:** covers the home first. Exports only when the export price pays.
- **Efficiency:** knows its losses per power level and picks efficient powers.
- **Standby use:** learns what the battery uses while waiting with energy stored. Small charges with a long wait are dropped.
- **End of plan:** stored energy keeps its value; no emptying for nothing.
- **No flapping:** short gaps in a charge or discharge run are bridged.
- **Tax refund (NL):** when on in the Energy Price device, the plan counts the monthly refund. The battery money includes its share; the chart shows export + refund.

**Inputs from other devices** (all optional):
- **Energy Price:** import and export price.
- **Solar Monitor:** solar forecast.
- **Grid Monitor:** home load forecast, fuse, capacity tariff. Without it: a fixed home load.
- **EV Charger / appliances:** their planned load.

---

## Key settings

- **Minimum profit per kWh:** extra a grid charge must earn. Starts at 10% of the mean price.
- **Wear cost per kWh:** or calculate it from purchase price and cycles.
- **Extra precise planning:** LP planner, about 1% better, up to 4% with peak limiting. Uses much more memory; turns itself off after an app crash.
- **Plan together with other batteries:** one plan, one mode and one minimum profit for the group. With old ROI flow cards, only those of the first battery set it.
- **Also discharge for the car:** off: the battery does not charge the EV.
- **Protect the main fuse / Limit peaks:** uses the Grid Monitor's limits. With built-in control the battery also keeps to its max. export.
- **Battery phase:** Automatic (learned from the meter), L1, L2, L3 or 3 phases.
- **Reserve (%):** kept for fuse and peak protection.
- **Calibrate every (days):** now and then fully empty and full, so the SoC stays right.
- **Learned:** shows usable capacity, losses and minimum useful power.
- **Chart:** show power, charge level, export price and legend.

---

## Control

- **Built-in:** tick **Let the app control the battery**. The app sets the power.
- **Own logic, built-in control:** let flows set the mode, the app does the rest.
- **By flows:** control off. Use **New planned battery power** or **New power for grid target**.

---

## Flow cards

**Triggers**
- Battery mode changed
- New planned battery power (inverted)
- New power for grid target (inverted)

**Conditions**
- Battery mode is / is not …

**Actions**
- Set battery mode … for … minutes (0: until changed)
- Provide planned battery power
- Set battery cost: minimum profit or wear per kWh
- Calibrate battery: start / stop
- Set grid target (all batteries)

---

## Widgets

- **Battery:** charge, discharge and charge level per day, 4 weeks and year.
- **Energy plan:** the battery plan next to prices, solar and home load.
