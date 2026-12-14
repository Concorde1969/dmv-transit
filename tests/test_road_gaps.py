"""Long straight jumps in bus shapes are routed over roads (ingest/gtfs/road_gaps.py)."""

from __future__ import annotations

import json
from types import SimpleNamespace

import httpx

from transit_mcp.ingest.gtfs import road_gaps
from transit_mcp.ingest.gtfs.shapes import decode, encode

# A coach shape that jumps ~40 km in a straight line from Laurel to Baltimore (both in
# the region), and a rail shape with the same jump.
LAUREL, BALTIMORE = (39.0990, -76.8480), (39.2904, -76.6122)
ROAD = [LAUREL, (39.1500, -76.7800), (39.2100, -76.7000), (39.2600, -76.6500), BALTIMORE]


def _db(tmp_db):
    db = tmp_db
    for feed, mode in (("coach", "intercity_bus"), ("train", "rail")):
        db.conn.execute("INSERT INTO gtfs_feeds (feed_id, agency_name, mode, status) "
                        "VALUES (?, ?, ?, 'loaded')", (feed, feed, mode))
        db.conn.execute("INSERT INTO gtfs_shapes (feed_id, shape_id, polyline, n_points) "
                        "VALUES (?, 's1', ?, 2)", (feed, encode([LAUREL, BALTIMORE])))
    db.conn.commit()
    return db


def _ors(calls):
    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(json.loads(request.content))
        coords = [[lon, lat] for lat, lon in ROAD]
        return httpx.Response(200, json={"features": [{"geometry": {"coordinates": coords}}]})
    return httpx.Client(transport=httpx.MockTransport(handler))


def _shape(db, feed):
    return decode(db.conn.execute("SELECT polyline FROM gtfs_shapes WHERE feed_id = ?",
                                  (feed,)).fetchone()[0])


def test_bus_jump_follows_the_road_and_rail_is_left_alone(tmp_db):
    db, calls = _db(tmp_db), []
    settings = SimpleNamespace(ors_api_key="test-key")
    stats = road_gaps.fill(db, settings, http=_ors(calls))
    assert stats["filled"] == 1 and stats["shapes"] == 1 and stats["asked"] == 1
    coach = _shape(db, "coach")
    assert coach[0] == LAUREL and coach[-1] == BALTIMORE and len(coach) > 2
    assert _shape(db, "train") == [LAUREL, BALTIMORE]            # rail: untouched
    assert db.conn.execute("SELECT value FROM schema_meta WHERE key = "
                           "'shapes_filled_at'").fetchone()

    # A feed reload brings the jump back: the stored road is used, nothing is asked.
    db.conn.execute("UPDATE gtfs_shapes SET polyline = ? WHERE feed_id = 'coach'",
                    (encode([LAUREL, BALTIMORE]),))
    stats = road_gaps.fill(db, settings, http=_ors(calls))
    assert stats["filled"] == 1 and stats["asked"] == 0 and len(calls) == 1


def test_without_a_key_the_jump_waits(tmp_db):
    db = _db(tmp_db)
    stats = road_gaps.fill(db, SimpleNamespace(ors_api_key=None), http=_ors([]))
    assert stats == {"shapes": 0, "filled": 0, "asked": 0, "waiting": 1, "no_road": 0}
    assert _shape(db, "coach") == [LAUREL, BALTIMORE]
