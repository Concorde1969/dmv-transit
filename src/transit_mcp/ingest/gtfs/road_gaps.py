"""Fill the straight jumps in bus route shapes with the roads the bus drives.

Some feeds draw a long stretch of a route as one straight line: FlixBus's feed (FlixBus
and Greyhound coaches) jumps hundreds of kilometres between two points of a shape. On the
map that's a ruler-straight line across the countryside. Where a bus shape jumps more
than ``GAP_M`` and either end is in the planner region, the jump is routed over roads
with openrouteservice (driving-car) and the road path takes its place in ``gtfs_shapes``.

Only how a line is drawn between two of its own points changes: which routes run, the
stops they make and their times still come only from the feeds. Rail and ferry shapes
are left alone. Each routed jump is kept in ``road_fills`` (keyed by its two ends), so
reloading a feed doesn't ask openrouteservice again.
"""

from __future__ import annotations

import logging
import time
from datetime import UTC, datetime

import httpx

from transit_mcp.db.database import Database
from transit_mcp.geocode import in_region
from transit_mcp.ingest.gtfs.clusters import haversine_m
from transit_mcp.ingest.gtfs.shapes import TOLERANCE_M, decode, encode, simplify
from transit_mcp.walking import ORS_BASE

log = logging.getLogger("transit_mcp.road_gaps")

GAP_M = 15_000            # a straight jump longer than this isn't how a bus drives
BUS_MODES = ("bus", "commuter_bus", "intercity_bus")
MAX_CALLS = 60            # openrouteservice requests per run (the rest wait for the next)
PAUSE_S = 1.6             # under openrouteservice's 40 a minute
DETOUR_MAX = 2.5          # a road path this much longer than the jump is something else
NO_ROUTE = ""             # remembered: openrouteservice found no road between the ends


def _key(a: tuple[float, float], b: tuple[float, float]) -> str:
    return f"{a[0]:.5f},{a[1]:.5f};{b[0]:.5f},{b[1]:.5f}"


def _length_m(points: list[tuple[float, float]]) -> float:
    return sum(haversine_m(p[0], p[1], q[0], q[1]) for p, q in zip(points, points[1:]))


def _ensure_table(db: Database) -> None:
    db.conn.execute("CREATE TABLE IF NOT EXISTS road_fills (key TEXT PRIMARY KEY, "
                    "polyline TEXT NOT NULL, fetched_at TEXT NOT NULL)")


def _route(http: httpx.Client, api_key: str, a, b) -> str | None:
    """The road path from a to b as an encoded polyline, NO_ROUTE if there's none, or
    None if openrouteservice couldn't be asked (try again next run)."""
    try:
        r = http.post(ORS_BASE.format("driving-car"),
                      headers={"Authorization": api_key, "Accept": "application/geo+json"},
                      json={"coordinates": [[a[1], a[0]], [b[1], b[0]]],
                            "instructions": False, "radiuses": [1000, 1000]})
    except httpx.HTTPError as exc:
        log.warning("road gaps: openrouteservice unreachable: %s", exc)
        return None
    if r.status_code in (401, 403, 410, 429) or r.status_code >= 500:
        log.warning("road gaps: openrouteservice said %s", r.status_code)
        return None
    if r.status_code != 200:                     # 404 and friends: no road between them
        return NO_ROUTE
    try:
        coords = r.json()["features"][0]["geometry"]["coordinates"]
    except (KeyError, IndexError, TypeError, ValueError):
        return None
    path = [(lat, lon) for lon, lat, *_ in coords]
    straight = haversine_m(a[0], a[1], b[0], b[1])
    if len(path) < 2 or _length_m(path) > DETOUR_MAX * straight:
        return NO_ROUTE
    return encode(simplify(path, TOLERANCE_M))


def fill(db: Database, settings, *, max_calls: int = MAX_CALLS,
         http: httpx.Client | None = None) -> dict:
    """Route the long straight jumps of bus shapes in the region and splice the roads in.
    Returns counts: shapes changed, jumps filled, asked (openrouteservice requests),
    waiting (jumps left for the next run)."""
    _ensure_table(db)
    conn = db.conn
    stats = {"shapes": 0, "filled": 0, "asked": 0, "waiting": 0, "no_road": 0}
    api_key = getattr(settings, "ors_api_key", None)
    cached = {r[0]: r[1] for r in conn.execute("SELECT key, polyline FROM road_fills")}
    marks = ",".join("?" * len(BUS_MODES))
    rows = conn.execute(
        f"SELECT s.feed_id, s.shape_id, s.polyline FROM gtfs_shapes s JOIN gtfs_feeds f "
        f"ON f.feed_id = s.feed_id WHERE f.mode IN ({marks})", BUS_MODES).fetchall()
    client = http or httpx.Client(timeout=30.0)
    try:
        for feed_id, shape_id, polyline in rows:
            if not polyline:
                continue
            points = decode(polyline)
            out, changed = [points[0]], False
            for a, b in zip(points, points[1:]):
                jump = haversine_m(a[0], a[1], b[0], b[1]) > GAP_M
                if jump and (in_region(*a) or in_region(*b)):
                    key = _key(a, b)
                    road = cached.get(key)
                    if road is None and api_key and stats["asked"] < max_calls:
                        if stats["asked"]:
                            time.sleep(PAUSE_S)
                        stats["asked"] += 1
                        road = _route(client, api_key, a, b)
                        if road is not None:
                            cached[key] = road
                            conn.execute("INSERT OR REPLACE INTO road_fills VALUES (?, ?, ?)",
                                         (key, road, datetime.now(UTC).isoformat(timespec="seconds")))
                    if road is None:
                        stats["waiting"] += 1
                    elif road == NO_ROUTE:
                        stats["no_road"] += 1
                    else:
                        middle = decode(road)[1:-1]
                        if middle:                     # (a straight road adds nothing)
                            out.extend(middle)
                            stats["filled"] += 1
                            changed = True
                out.append(b)
            if changed:
                conn.execute("UPDATE gtfs_shapes SET polyline = ?, n_points = ? "
                             "WHERE feed_id = ? AND shape_id = ?",
                             (encode(out), len(out), feed_id, shape_id))
                stats["shapes"] += 1
    finally:
        if http is None:
            client.close()
    if stats["shapes"]:
        # The Explore map rebuilds when this changes (chat/explore_api.py).
        conn.execute("INSERT OR REPLACE INTO schema_meta (key, value) VALUES "
                     "('shapes_filled_at', ?)", (datetime.now(UTC).isoformat(),))
    conn.commit()
    log.info("road gaps: %s", stats)
    return stats
