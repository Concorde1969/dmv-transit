# Long-Distance Analyzer (dmvtransit.com/long-distance-analyzer)

A static page, served by Caddy (`deploy/Caddyfile`, which lists every file it may serve: add new ones there).

| Tab | Code | Data |
|---|---|---|
| Travel today | `app.js` | `data/map.json` |
| Try a new route | `planner.js`, loaded when the tab is opened | `data/model.json` and the trip tables `data/*.bin.gz` |

All five data files come from one run of `ridership_analysis/national/scripts/h_export.py`. Replace them together: they share
stop, route and place numbering.

The route model runs in the visitor's browser: `worker.js` (a web worker) runs `model.js`. It costs the server only a download,
about 0.3 MB for the first tab and 14 MB more for the second.

Links: `#new-route` opens the second tab, and `#r=kind~buses a day~days a week~fare ratio~lng,lat~lng,lat~name` opens a drawn
route. The fare ratio is left out at today's typical fare.

## Basemap
`/tiles/us.pmtiles` is the lower 48 at zoom 0 to 8 (62 MB), cut from Protomaps' free world build (OpenStreetMap data). It is
not in git. On this PC it is `data/map/us.pmtiles`; on the server, `~/dmvtransit/map/us.pmtiles`. To cut it again:

    data/map/.tool/pmtiles extract https://build.protomaps.com/<YYYYMMDD>.pmtiles data/map/us.pmtiles --bbox=-128,23,-64,51.5 --maxzoom=8

## Google Analytics
Same tag and event names as the DMV Transit Analyzer, told apart by the page path `/long-distance-analyzer/`. Never send the stops
or name of a drawn route: the privacy page says we don't. The local preview leaves the tag out.

## Preview and deploy
`python national_analyzer/serve.py`, then http://localhost:8772/long-distance-analyzer/.

Upload the basemap once, before the page goes live, then deploy as usual:

    powershell -ExecutionPolicy Bypass -File deploy\lightsail\remote.ps1 -Upload data\map\us.pmtiles -To '~/dmvtransit/map/us.pmtiles'
    powershell -ExecutionPolicy Bypass -File deploy\lightsail\remote.ps1 'bash ~/dmvtransit/deploy/update.sh'

After a change to `deploy/Caddyfile` alone, recreate the Caddy container as well (`docker compose up -d --force-recreate caddy`): it
keeps reading the old file otherwise.
