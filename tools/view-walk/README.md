# View walk

Clicks through the price pair/repair view (`drivers/price/pair/setup.html`) in headless Chrome, with the real
`lib/helpers/PriceSetup.js` handlers and a fixed market price (85 €/MWh). Per page: a text dump and layout checks.

Setup (once): Homey's view CSS and fonts from the Dev Homey into `css/` and `font/roboto/`
(`/css/homey.css`, its `_*.css` imports and `/font/roboto/*.ttf`; see the `reference-homey-view-css` memory).

- All cases: `./matrix.sh` → one line per case; a good case ends in `CREATE DONE` (pair) or `REPAIR SET` with nothing after the last `|`.
- One case: `node server.js &` then `node walk.js cases/<name>.json`; screenshots of `{shot:1}` steps in `out/`.

Case file: `lang`, `height` (700 small, 850 normal phone), `mode` (pair/repair), `preset.settings` (repair device),
`preset.file` (another view copy, to prove a check catches a bug), `steps`: `next`, `back`, `click` (visible text),
`set` [id, value], `select` [id, option text], `dump`, `shot`, `eval`, `walk` (Next until saved; `"all"` ticks every checkbox first).

Checks (`!! CHECK`): a label without a visible control, a title at the end of a page, an empty page, a page taller than the screen.
`!! NOTFOUND` = a failed click: always a failure.

Other drivers (generic `PairSetup.js` view): case key `driver` (grid, power, gas, water, solar, battery, evCharger) and
`view` (setup, budget, repair_start); `generic.js` runs the real driver handlers on the fake source devices in `devices.js`.
Preset: `fromList` (repair via source choice), `only` (repair of one step, e.g. control), `settings`, `source` (list name), `noPrice`. All: `./gmatrix.sh` (cases/g_*).

Home situations (both views): preset `prices` [{commodity, group, name}] (other price devices), `meters` [{driver, group, name}]
(price view), `flows` [{commodity, group, name}] (tariff flows, price view), `others` [names] (other devices of the same driver)
and `evChargers` (generic). Case keys `expect` / `absent`: texts that must / must not appear on any page (`!! EXPECT` / `!! ABSENT`).
Situation cases: `cases/h_*` (`./gmatrix.sh h_`).

`./pmatrix.sh <prefix>` runs the generic cases three at a time, each worker with its own server (`WALK_PORT`).
