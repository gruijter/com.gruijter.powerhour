# 🚗 Smart EV Charger

**Charges your car at the cheapest time or on solar, ready when you leave.**
[← Overview](../README.md)

---

## What it does

- Plans charging days ahead in 15-minute blocks (also with hourly prices), on price and solar.
- Learns when you leave and how much you drive.
- Reaches the needed SoC before every departure.
- Tops up when the price is unusually low.
- Works with or without a car app.
- Protects the main fuse per phase, together with the batteries.

---

## Setup

🎬 [Charge your car cheaply, ready when you leave (video)](https://www.youtube.com/watch?v=4O0LqCpMzkk)

1. **Add Device** → **Power by the Hour** → **Smart EV Charger**.
2. Pick charger + car (*Car (Charger)*, listed first) or the charger alone (charger icon).
3. Check battery capacity, reserve level, daily maximum and price. Done.

- **Charger:** class *EV charger*, or Homey's energy setting *This device is an EV charger*. A smart plug works too.
- **Car (optional):** gives real SoC, home/away and charge state.
- **Repair:** other charger or car, device values, charger power and fuse, minimum level, prices, departure times, budget. The device settings only show the values.
- A charger (or charger + car) that already has a device is not listed again. A charger with a device of its own is not listed with a car, and the other way round.

---

## Modes

| Mode | What it does |
|---|---|
| **Smart** | Cheapest charging that is ready before departure. |
| **Solar only** | Solar surplus only. Optional: some grid power next to it. |
| **Charge now** | Straight to the daily maximum; without prices until the car is full. |
| **Don't charge** | No charging. |

- On the tile **Charge now** and **Don't charge** end by themselves (**Temporary mode max.**, 0: never); the previous mode returns. A shared charger that must stay off: set it to 0.
- By flow: any mode for a number of minutes (0: until changed).

- Below the **Minimum level** it always charges right away.

---

## How Smart works

**Every need is a target:** "SoC at least X before time T".
- Each expected departure: reserve + that day's trips (or your min. SoC).
- Below reserve: back to it within **Back to reserve within (h)**.
- Below minimum level: now.

**It picks the cheapest charging that meets all targets:**
- **Days ahead:** beyond the known prices it uses expected prices. A cheap weekend fills up for the week.
- **Solar:** surplus counts at the export price, what it would earn exported. Below 0 counts as 0 when the panels can be limited.
- **Cheap extra:** up to the daily maximum when clearly cheaper than usual (learned), or below your fixed price. ≤ 0 is always cheap.
- **Max. price:** no charging at home above it.
- **No flapping:** short pauses are bridged, short sessions extended to the **Min. charging time**.
- **No SoC known:** plans on the usual energy per session.

**Learns your driving:** departure times and trip use per weekday. Short trips (< **Min. trip use**) and away periods are not learned. Off: untick **Learn driving pattern**. **Retrain departure learning** (maintenance): start again.

---

## Key settings

- **Reserve level / Minimum level / Daily maximum (%)**
- **Charge to daily maximum when cheap:** Automatic, below **Cheap price**, or off.
- **Max. price** and **Max. grid power on solar (W)**.
- **Max. charging power** (0: measured) and **Variable charging power**.
- **Min. charging time (minutes):** no shorter sessions (default 30).
- **Control charger:** off: drive the charger with your own flows.
- **Charger phase:** Automatic (learned from the meter), L1, L2, L3 or 3 phases.
- **Charger guards the main fuse itself:** the app does not cut the charger on an overload.
- **Monday to Sunday departure:** a time per weekday overrides the learned one.
- **Away periods:** e.g. `2026-09-17/2026-10-01, 2026-12-24`.
- **Plug on without car, Shared charger, Start charging in the car, V2X.**

---

## Flow cards

**Triggers**
- Car status changed
- Charge mode changed
- Car not plugged in while charging is needed
- New planned charging power

**Conditions**
- Car status is / is not …
- Charge mode is / is not …

**Actions**
- Set charge mode … for … minutes (0: until changed)
- Departure today/tomorrow at …, min. SoC … (empty: unchanged; `auto`; `-` = car not used). Not reachable? The card gives an error with the reason.
- Car away from … to …
- Car has left / is home
- Set car SoC

---

## Widgets

- **EV charger:** charging and charge level per day, 4 weeks and year.
- **Energy plan:** the charge plan next to prices, solar and home load.
