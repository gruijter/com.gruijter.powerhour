# 💶 Energy Price

**Your real price, per 15 minutes or per hour: market or fixed, with all markups and taxes.**
[← Overview](../README.md)

<img src="https://us1.discourse-cdn.com/flex025/uploads/athom/optimized/3X/b/5/b536b76cdb308d7d3745e087f17280ac481600b4_2_182x500.jpeg" alt="Price chart" width="180"/>

---

## What it does

- Electricity, gas or water. Dynamic or fixed.
- 15-minute or hourly prices, as your supplier bills.
- Supplier markup, taxes, VAT, time-of-day and weekend markups, also per season and on public holidays.
- Own export price, with an optional minimum or a solar bonus.
- Price steps by volume, e.g. dearer above 5000 kWh a year.
- Lowest and highest hours of the day, coloured in chart and widget.
- 4-week average price.
- AI price forecast until tomorrow's prices are out.
- Sends the price to all devices in its **tariff group**.
- Flow cards for cheapest and most expensive periods and blocks.

---

## Setup

🎬 [Get started in 3 steps (video)](https://www.youtube.com/watch?v=n6_grpBxgxU&t=14s)

1. **Add Device** → **Power by the Hour** → **Energy Price**.
2. Answer the wizard from your contract: type, zone, import price, export price.
3. Pick a tariff group. Done.

- **Price now** shows the result while you type.
- Each amount: incl. or excl. VAT, as on your contract.
- **Repair:** same wizard, to change anything. The device settings only show the values.
- **New contract later?** In Repair choose **From a date**. The change starts at midnight on that date; planners already use the new prices.
- 🎬 Dutch contract, prices from 2027: [Energieprijs klaar voor 2027 (video, in Dutch)](https://www.youtube.com/watch?v=G6LYe8RG0t4)
- Only one price device per tariff group. Two? You get a warning.

**Terms:** **import** = from the grid to your home (bill: consumption, supply). **Export** = from your home to the grid (bill: feed-in). Grid power: + import, − export.

---

## How the price is made

| Your contract | Formula in use |
|---|---|
| Markup 0.02 and tax 0.1108 excl. VAT, VAT 21% | `(market + 0.02 + 0.1108) * 1.21` |
| Tax incl. VAT, plus time-of-day markup | `(market + 0.02 + tod) * 1.21 + 0.1108` |
| Export: market minus 0.02, no VAT | `market - 0.02` |

- **Variable markup (%):** on the market price (fixed: on the supplier markup).
- **Time-of-day markup:** `7:0.05;23:0` = +0.05 from 07:00, 0 from 23:00. Quarters too: `7:30:0.05`.
- **Market price not below zero:** the import market price counts as 0 when negative.
- **Weekend markup:** Saturday and Sunday, replaces time-of-day. Can be 0. Tick **Price depends on the time of day** for weekend times, also per season.
- **Other times in some months:** e.g. a winter tariff from November to March. Outside those months the normal times apply.
- **Public holidays as weekend:** national holidays get the weekend markup and times.
- **Markup by volume:** extra per kWh from a number of kWh per day, month or year, e.g. `from 5000 kWh: +0.05`. Counted by the grid meter in the same tariff group.
- **Solar export bonus:** extra on export from your panels, e.g. 30% of the market price between 9:00 and 17:00, and/or a fixed amount per kWh (Zonneplan: 10% + 0.022). In the Netherlands, ticking it fills in Zonneplan's bonus. Batteries never plan for it. The device then also shows **Price now (solar export)**.
- **Minimum export price:** the higher of a fixed amount and a % of the supply or import price.
- **Energy tax back on battery export (NL, from 2027):** tick this if your supplier refunds the energy tax on grid power that a battery later exports. Loss factor: default 1.10. Refund per kWh = the tax incl. VAT. 🎬 [How it works (video, in Dutch)](https://www.youtube.com/watch?v=G6LYe8RG0t4&t=130s)

**Own formula (advanced):** names `market`, `tod`, `weekend`, `tier`, `markup`, `tax`, `vat`, `percent`, `abspercent`; export also `import`, `supply`. Functions `min()`, `max()`, `abs()`, `if()`, and `<` `>` `==`.
Examples: `max(market - 0.02, import * 0.5)`, or no export pay below zero: `if(market < 0, 0, 0.08)`.

---

## Types

- **Fixed:** no market prices. Day/night and weekend tariffs still work everywhere.
- **Fixed import, dynamic export:** choose **Dynamic**, then **Fixed price per kWh** at the import price. The other way round works too.
- **No price device at all:** choose **Fixed tariff** in the meter's price step.
- **Gas:** one price per day (TTF). No cheapest-period cards.
- **Water:** price per m³, always fixed.

---

## Sources, forecast, currency

- **Price provider:** Automatic picks the best source for your zone, with fallback.
- **ENTSO-E key:** a shared key is built in. Own free key: register at [ENTSO-E](https://transparency.entsoe.eu/), mail `transparency@entsoe.eu` (*Restful API access*).
- **Forecast prices:** AI prices for the planners to look further ahead. Automatic picks a source for your zone (Energy Price Forecast EU, EPEX Predictor, Stekker), with fallback. energyforecast.de needs your own API key.
- **Currency:** fixed exchange rate, or daily ECB rate.
- **Lowest and highest hours per day:** how many hours get the cheap and dear colour.

---

## Flow cards

🎬 [Switch on your devices at the cheapest time, with flows (video)](https://www.youtube.com/watch?v=g6WYclPr5RM)

**Amounts:** quarters, half hours or hours. **Windows:** next H hours (0 = all) or between t1 and t2. **Times:** `7:30`, `7.5`, or a tag.

**Triggers**
- A new price period started
- New prices received for today / tomorrow / next hours
- The price becomes one of the cheapest / most expensive N … (next H hours / between times)
- The cheapest / most expensive block of D … starts (next H hours / between times)
- The price becomes P% above / below the average of …

**Conditions**
- The price is one of the cheapest / most expensive N …
- The cheapest / most expensive block of D … is now
- The price is P% above / below the average of …

**Actions**
- Find the cheapest / most expensive block in the next H hours, before a time (tokens: start, end, minutes until, average, price limit). A block that has already begun starts now and ends at its own end time.
- Provide import / export prices JSON
- Set a price component
- Set time-of-day markup or own formula

---

## Examples

- **Dishwasher:** cheapest 2-hour block between 22:00 and 07:00 starts → plug on.
- **Boiler:** new price period AND price is one of the cheapest 4 hours → relay on.
- **Heat pump:** price becomes 30% above the 8-hour average → eco mode.
- **Notify:** new prices for tomorrow → find cheapest 3-hour block → notification.

---

## Widget

**Price:** today, tomorrow and the next hours, coloured cheap to dear. Lowest, highest and average with time. Tap a slot for its prices.

---

## From the old Day-Ahead price drivers

🎬 [From v8 to v9 in 5 steps (video)](https://www.youtube.com/watch?v=ro2t0mFj1F0)

- Old `dap`, `dap15` and `dapg` devices keep working, but can't be added.
- Add an **Energy Price** device; **Take over settings** copies the old one.
- The new device takes over the tariff group.
- Rebuild flows with the new cards (the timeline lists them), then delete the old device.

---

## Developer API

Other apps and HomeyScript can read all prices: **[README.prices-api.md](./README.prices-api.md)**.
