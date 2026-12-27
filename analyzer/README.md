# DMV Transit Analyzer (dmvtransit.com/dmvtransit-analyzer)

A static page, served by Caddy (`deploy/Caddyfile`, which lists every file it may serve: add new ones there).

| Tab | Code | Data |
|---|---|---|
| Ridership today | `app.js` | `data/demand.json`, from `ridership_analysis/scripts/build_map_data.py` |
| Try a new route | `planner.js`, loaded when the tab is opened | `data/model/*.json`, from the `dmvdemand` package |

The route model runs in the visitor's browser: `worker.js` (web workers) runs `model.js`, which drives `engine.js`,
the path engine compiled from C to WebAssembly. It costs the server only a download of about 6 MB. It needs
`'wasm-unsafe-eval'` and `worker-src 'self'` in the site's Content-Security-Policy, both already there.

Links: `#new-route` opens the second tab, and `#r=kind~peak~offpeak~lng,lat~lng,lat~name` opens a drawn route.

## Google Analytics
Same tag as the rest of the site, so visits show under the page path `/dmvtransit-analyzer/`. Events: `analyzer_new_route_open`,
`analyzer_corridor_open` (`corridor`), `analyzer_estimate_start`, `analyzer_estimate_done` and `analyzer_route_share` (`route_type`).
Never send the stops or name of a drawn route: the privacy page says we don't.

## Rebuild the model's data
In the `dmvdemand` package: `python -m dmvdemand build`, `solve`, `train`, then `web`, which writes `network.json` and
`demand.json`. `counts`, `zones`, `summary`, `corridors` and `routes` come from the same training run, so replace
all seven together: they share stop, route and tract numbering. After a retrain on the same network, `scripts/publish.py` and then
`scripts/corridors.js` do this. The "Busy flows" table in `planner.js` is from the first training run.

A new route also makes new trips: trips between two places grow by `((1 + odds after) / (1 + odds before))^gen`, with `gen` set so that
without transit 21% of its trips would not be made (rider surveys at 19 US agencies, 1996–98). New transit trips are split by where
they come from: car, walking and cycling, other, or not made today.

Trip patterns by every mode: Kang et al., *Multiscale dynamic human mobility flow dataset in the U.S. during the COVID-19
epidemic*, Scientific Data 7:390 (2020). Population: 2020 Census. How residents of each county travel:
TPB Regional Travel Survey 2017–18. No person-level data is in any file.

## Preview and deploy
`python analyzer/serve.py`, then http://localhost:8771/dmvtransit-analyzer/. After a change to `deploy/Caddyfile`, recreate the
Caddy container as well (`docker compose up -d --force-recreate caddy`): it keeps reading the old file otherwise.
