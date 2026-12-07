"""Download the Colorado GTFS feeds through Transitland, reusing DMV Transit's fetcher.

    .venv\\Scripts\\python coco\\tools\\fetch_feeds.py [onestop_id ...]

Order per feed (see transit_mcp.ingest.transitland.fetch_gtfs): the URL Transitland
lists -> Transitland's hosted copy (metered against the shared monthly budget).
Zips land in coco/feeds/<onestop_id>.zip; feeds already downloaded today are skipped.
"""
from __future__ import annotations

import sys
import time
from pathlib import Path

from transit_mcp.api_budget import ApiBudget
from transit_mcp.config import Settings
from transit_mcp.ingest.http import HttpClient
from transit_mcp.ingest.transitland import fetch_gtfs

FEEDS = [
    "f-9xj-rtd",
    "f-9xj-transfortcityoffortcollins",
    "f-cityofloveland~co~us",
    "f-loveland~transit~co~us",
    "f-broomfield~co~us",
    "f-coloradosprings~co~us",           # Mountain Metro's on-demand service only
    "f-9wvk-mountainmetropolitantransit",  # Mountain Metro fixed routes (Colorado Springs)
    "f-pueblo~co~us",
    "f-9x-bustang~co~us",
    "f-denver~rtd~bustang",
    "f-dsi~co~us",
    "f-9xj5s-viamobilityservices~co~us",
    "f-greeley~evans~transit",
    "f-kimballcountytransit~ne~us",
    "f-cityoffountaintransit~co~us",
    "f-9-amtrak~amtrakcalifornia~amtrakcharteredvehicle",
    "f-9-flixbus",
    # Smaller local and mountain systems
    "f-northeastern~colorado~association~of~local~governments",
    "f-prairieexpress~co~us",
    "f-slv~freedom~company",
    "f-steamboatsprings~co~us",
    "f-9xh3-vailtransit",
    "f-archuleta~county",
    "f-durango~transit~co",
    "f-roadrunnertransit~co~us",
    "f-9xhv-nps~romo~shuttles",
    "f-estestransit~co~us",
    "f-homejames~co~us",
    "f-9wg-rfta",
    "f-9xhg-winterpark~co~us",
    "f-9xh-ecotransit~co~us",
    "f-summitstage~co~us",
]
OUT = Path(__file__).resolve().parents[1] / "feeds"


def main(ids: list[str]) -> int:
    settings = Settings()
    budget = ApiBudget.transitland(None, settings, shared=True)
    OUT.mkdir(exist_ok=True)
    failed = []
    with HttpClient(user_agent=settings.http_user_agent, timeout=120.0) as http:
        for fid in ids:
            dest = OUT / f"{fid.replace('~', '_')}.zip"
            if dest.is_file() and time.time() - dest.stat().st_mtime < 86400:
                print(f"= {fid}: already downloaded today")
                continue
            try:
                res, notes = fetch_gtfs(slug=fid, transitland_id=fid, agency_url=None, auth_env=None,
                                        atlas_file=None, settings=settings, http=http, budget=budget)
            except FileNotFoundError as exc:
                print(f"! {fid}: {exc}")
                failed.append(fid)
                continue
            dest.write_bytes(res.content)
            print(f"+ {fid}: {len(res.content) / 1e6:.1f} MB via {res.via}"
                  + (f" ({'; '.join(notes)})" if notes else ""))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:] or FEEDS))
