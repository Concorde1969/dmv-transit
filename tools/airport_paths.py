"""Draw the walks inside an airport, between its rail station and its terminals.

The trip planner draws these on the map in place of a straight line (Reagan National:
the walk to American Airlines, to Terminal 2 for every other airline, and on through
Terminal 2 to Terminal 1). Which walks an airport has comes from ``paths`` on its
``[[airport.exits]]`` in src/transit_mcp/planning/airports.toml; this saves them to
src/transit_mcp/planning/airport_paths.json, which is committed with the code.

Run from the project folder, then open http://127.0.0.1:8790:
    .venv/Scripts/python tools/airport_paths.py [port]

Local only: it listens on 127.0.0.1 and writes into the project, so it isn't part of
the deployed site.
"""

from __future__ import annotations

import json
import math
import sqlite3
import sys
import tomllib
from pathlib import Path

import uvicorn
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

ROOT = Path(__file__).resolve().parent.parent
PKG = ROOT / "src" / "transit_mcp"
AIRPORTS = PKG / "planning" / "airports.toml"
PATHS = PKG / "planning" / "airport_paths.json"
EDITOR = Path(__file__).with_name("airport_paths_editor.html")
MAX_POINTS = 400
MAX_FROM_STATION_M = 2500


def _settings():
    sys.path.insert(0, str(ROOT / "src"))
    from transit_mcp.config import get_settings
    return get_settings()


def _dist_m(a, b) -> float:
    """Metres between two (lon, lat) points."""
    kx = 111_320 * math.cos(math.radians((a[1] + b[1]) / 2))
    return math.hypot((a[0] - b[0]) * kx, (a[1] - b[1]) * 111_320)


def airports() -> list[dict]:
    """The airports with walks to draw: their station, terminal and each exit's walks."""
    data = tomllib.loads(AIRPORTS.read_text("utf-8"))
    return [{"code": a["code"], "name": a["name"], "station": a["station"],
             "terminal": a["terminal"],
             "exits": [{"who": e["who"], "entrance": e["entrance"], "paths": e["paths"]}
                       for e in a.get("exits", []) if e.get("paths")]}
            for a in data.get("airport", []) if any(e.get("paths") for e in a.get("exits", []))]


def station_points(db: Path, entrance_ids: list[str]) -> list[dict]:
    """The station's GTFS entrances and walkway nodes, to draw from."""
    if not db.is_file() or not entrance_ids:
        return []
    con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
    con.row_factory = sqlite3.Row
    try:
        parent = con.execute("SELECT parent_station FROM gtfs_stops WHERE feed_id = 'wmata' "
                             "AND stop_id = ?", (entrance_ids[0],)).fetchone()
        if not parent:
            return []
        rows = con.execute(
            "SELECT stop_id, name, lat, lon, location_type FROM gtfs_stops WHERE feed_id = "
            "'wmata' AND parent_station = ? AND location_type IN (2, 3) AND lat IS NOT NULL",
            (parent["parent_station"],)).fetchall()
    finally:
        con.close()
    return [{"id": r["stop_id"], "name": r["name"], "lat": r["lat"], "lon": r["lon"],
             "entrance": r["location_type"] == 2} for r in rows]


def read_paths() -> dict:
    return json.loads(PATHS.read_text("utf-8")) if PATHS.is_file() else {
        "type": "FeatureCollection", "features": []}


app = FastAPI(title="Airport walks editor")
settings = _settings()
app.mount("/static", StaticFiles(directory=PKG / "chat" / "static"), name="static")


@app.get("/")
def editor() -> HTMLResponse:
    return HTMLResponse(EDITOR.read_text("utf-8"), headers={"Cache-Control": "no-store"})


@app.api_route("/tiles/dmv.pmtiles", methods=["GET", "HEAD"])
def tiles():
    path = Path(settings.map_tiles_path)
    if not path.is_file():
        raise HTTPException(404, "basemap not installed")
    return FileResponse(path, media_type="application/octet-stream")


@app.get("/api/context")
def context() -> JSONResponse:
    out = []
    for a in airports():
        ents = [e["entrance"] for e in a["exits"]]
        out.append({**a, "points": station_points(Path(settings.db_path), ents)})
    return JSONResponse({"airports": out, "paths": read_paths()})


@app.post("/api/paths")
async def save(request: Request) -> JSONResponse:
    body = await request.json()
    code = body.get("airport")
    ap = next((a for a in airports() if a["code"] == code), None)
    if not ap:
        raise HTTPException(400, f"no walks to draw at {code!r}")
    allowed = {(e["who"], label): e["entrance"] for e in ap["exits"] for label in e["paths"]}
    station = [ap["station"][1], ap["station"][0]]
    feats = []
    for p in body.get("paths", []):
        key = (p.get("exit"), p.get("label"))
        if key not in allowed:
            raise HTTPException(400, f"unknown walk {key}")
        coords = p.get("coordinates") or []
        if len(coords) == 1 or len(coords) > MAX_POINTS:
            raise HTTPException(400, f"{key[1]}: draw 2 to {MAX_POINTS} points")
        pts = []
        for c in coords:
            if (not isinstance(c, list) or len(c) != 2
                    or not all(isinstance(v, (int, float)) for v in c)):
                raise HTTPException(400, f"{key[1]}: a point isn't [lon, lat]")
            if _dist_m(c, station) > MAX_FROM_STATION_M:
                raise HTTPException(400, f"{key[1]}: a point is far from the airport")
            pts.append([round(c[0], 7), round(c[1], 7)])
        if pts:
            feats.append({"type": "Feature",
                          "properties": {"airport": code, "exit": key[0], "label": key[1],
                                         "entrance": allowed[key]},
                          "geometry": {"type": "LineString", "coordinates": pts}})
    keep = [f for f in read_paths()["features"] if f["properties"].get("airport") != code]
    data = {"type": "FeatureCollection", "features": keep + feats}
    PATHS.write_text(json.dumps(data, indent=1) + "\n", "utf-8")
    return JSONResponse({"saved": len(feats), "file": PATHS.relative_to(ROOT).as_posix()})


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8790
    print(f"Airport walks editor: http://127.0.0.1:{port}")
    uvicorn.run(app, host="127.0.0.1", port=port, log_level="warning")
