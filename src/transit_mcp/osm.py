"""OpenStreetMap places the trip planner uses, from the Overpass API: bike parking
(``amenity=bicycle_parking``) and park & ride lots (``amenity=parking`` with a
``park_ride`` tag other than ``no``) in the planner region.

Refreshed with the nightly data load when the copy is more than ``OSM_REFRESH_DAYS``
old (Overpass is a shared public service: once a week is plenty), and by
``transit-mcp ingest osm``. A failed refresh keeps the last copy.

Map data © OpenStreetMap contributors, ODbL.
"""

from __future__ import annotations

import json
import logging
import math
import time
from datetime import UTC, datetime, timedelta

import httpx

from transit_mcp.db.database import Database
from transit_mcp.geocode import REGION
from transit_mcp.ingest.gtfs.clusters import haversine_m

log = logging.getLogger("transit_mcp.osm")

ATTRIBUTION = "Bike parking and park & ride lots © OpenStreetMap contributors"
_BBOX = f"{REGION['south']},{REGION['west']},{REGION['north']},{REGION['east']}"
QUERIES = {
    "bike_parking": f'nwr["amenity"="bicycle_parking"]({_BBOX});',
    "park_ride": f'nwr["amenity"="parking"]["park_ride"]["park_ride"!="no"]({_BBOX});',
}
# Some public bike parking is private or for customers only: not for riders.
_PRIVATE = {"private", "customers", "no", "permit", "delivery"}


def _elements_to_rows(kind: str, elements: list[dict], at: str) -> list[tuple]:
    rows = []
    for e in elements:
        lat = e.get("lat", (e.get("center") or {}).get("lat"))
        lon = e.get("lon", (e.get("center") or {}).get("lon"))
        if lat is None or lon is None:
            continue
        tags = e.get("tags") or {}
        if tags.get("access") in _PRIVATE:
            continue
        rows.append((kind, f"{e['type']}/{e['id']}", round(lat, 7), round(lon, 7),
                     tags.get("name"), json.dumps(tags, separators=(",", ":")), at))
    return rows


def fetch(settings, kind: str, http: httpx.Client | None = None) -> list[dict]:
    """One kind of place from Overpass (raises on failure)."""
    query = f"[out:json][timeout:180];{QUERIES[kind]}out center tags;"
    own = http is None
    http = http or httpx.Client(timeout=240, headers={"User-Agent": settings.http_user_agent})
    try:
        last: Exception | None = None
        # Overpass servers are often busy for a moment: each in turn, twice.
        for attempt, url in enumerate(list(settings.overpass_urls) * 2):
            if attempt == len(settings.overpass_urls):
                time.sleep(15)
            try:
                r = http.post(url, data={"data": query})
                r.raise_for_status()
                return r.json()["elements"]
            except (httpx.HTTPError, ValueError, KeyError) as exc:
                log.warning("osm: %s from %s failed: %s", kind, url, exc)
                last = exc
        raise RuntimeError(f"Overpass unavailable for {kind}: {last}")
    finally:
        if own:
            http.close()


def last_fetched(db: Database) -> datetime | None:
    row = db.conn.execute("SELECT MIN(at) FROM (SELECT MAX(fetched_at) AS at FROM osm_places "
                          "GROUP BY kind)").fetchone()
    return datetime.fromisoformat(row[0]) if row and row[0] else None


def refresh(db: Database, settings, *, force: bool = False,
            http: httpx.Client | None = None) -> dict:
    """Re-fetch every kind when the copy is old (or ``force``). Returns counts."""
    when = last_fetched(db)
    if not force and when and datetime.now(UTC) - when < timedelta(
            days=settings.osm_refresh_days):
        return {"status": "fresh", "fetched_at": when.isoformat()}
    out: dict = {"status": "ok"}
    at = datetime.now(UTC).isoformat(timespec="seconds")
    for kind in QUERIES:
        try:
            rows = _elements_to_rows(kind, fetch(settings, kind, http), at)
        except Exception as exc:  # noqa: BLE001 - keep the last copy
            out[kind] = {"status": "error", "error": str(exc)[:200]}
            out["status"] = "partial"
            continue
        if not rows:       # an empty answer is a broken answer: keep what we had
            out[kind] = {"status": "empty"}
            continue
        db.conn.execute("DELETE FROM osm_places WHERE kind = ?", (kind,))
        db.conn.executemany("INSERT OR REPLACE INTO osm_places VALUES (?, ?, ?, ?, ?, ?, ?)",
                            rows)
        db.conn.commit()
        out[kind] = len(rows)
    return out


def places_near(db: Database, kind: str, lat: float, lon: float, radius_m: float
                ) -> list[dict]:
    """Places of one kind within ``radius_m``, nearest first, each with distance_m."""
    dlat = radius_m / 111_320.0
    dlon = radius_m / (111_320.0 * max(math.cos(math.radians(lat)), 0.1))
    try:
        rows = db.conn.execute(
            "SELECT osm_id, lat, lon, name, tags_json FROM osm_places WHERE kind = ? "
            "AND lat BETWEEN ? AND ? AND lon BETWEEN ? AND ?",
            (kind, lat - dlat, lat + dlat, lon - dlon, lon + dlon)).fetchall()
    except Exception:  # noqa: BLE001 - a database from before OSM places were kept
        return []
    out = []
    for r in rows:
        d = haversine_m(lat, lon, r["lat"], r["lon"])
        if d <= radius_m:
            out.append({"osm_id": r["osm_id"], "lat": r["lat"], "lon": r["lon"],
                        "name": r["name"], "tags": json.loads(r["tags_json"] or "{}"),
                        "distance_m": round(d)})
    out.sort(key=lambda x: x["distance_m"])
    return out
