"""Bike, bikeshare and drive to transit, and biking the whole way (planning/access.py),
on a tiny made-up network (Monday 2026-10-26, 08:00 Eastern).

    bus feed:  A ──R1── C      A is ~2 km north of HOME (too far to walk: a 13-minute
                               bike ride), C is next to WORK.
"""

from __future__ import annotations

import json
from datetime import datetime
from types import SimpleNamespace
from zoneinfo import ZoneInfo

import pytest

from transit_mcp import osm
from transit_mcp.planning.access import (
    Access,
    BikeRules,
    bike_only,
    merge_options,
    plan_modes,
    prune,
)
from transit_mcp.planning.live import LivePlanner, LiveSettings, Point
from transit_mcp.walking import apply_walk

TZ = ZoneInfo("America/New_York")
NOW = datetime(2026, 10, 26, 8, 0, tzinfo=TZ)          # a Monday
HOME = Point(38.8820, -77.0300, "Home")
WORK = Point(38.9302, -77.0300, "Work")
STOP_A = (38.9000, -77.0300)                            # ~2.0 km north of HOME
STOP_C = (38.9300, -77.0300)


@pytest.fixture
def net(tmp_db):
    db = tmp_db
    db.conn.executemany("INSERT INTO gtfs_stops (feed_id, stop_id, name, lat, lon) "
                        "VALUES (?, ?, ?, ?, ?)",
                        [("bus", "A", "Stop A", *STOP_A), ("bus", "C", "Stop C", *STOP_C)])
    db.conn.execute("INSERT INTO gtfs_calendar (feed_id, service_id, monday, tuesday, "
                    "wednesday, thursday, friday, start_date, end_date) VALUES "
                    "('bus', 'WK', 1, 1, 1, 1, 1, '20260101', '20271231')")
    db.conn.execute("INSERT INTO gtfs_routes (feed_id, route_id, short_name, color, "
                    "route_type) VALUES ('bus', 'R1', '10', 'C8102E', 3)")
    for trip, dep, arr, bikes in (("t1", "08:20:00", "08:35:00", None),
                                  ("t2", "08:40:00", "08:55:00", None)):
        db.conn.execute("INSERT INTO gtfs_trips (feed_id, trip_id, route_id, service_id, "
                        "headsign, bikes_allowed) VALUES ('bus', ?, 'R1', 'WK', 'to C', ?)",
                        (trip, bikes))
        db.conn.executemany(
            "INSERT INTO gtfs_stop_times (feed_id, trip_id, stop_id, stop_sequence, "
            "arrival_time, departure_time) VALUES ('bus', ?, ?, ?, ?, ?)",
            [(trip, "A", 1, dep, dep), (trip, "C", 2, arr, arr)])
    db.commit()
    return db


def _settings(**over):
    base = dict(trip_bike_max_min=15, trip_bike_m_per_min=200.0, trip_drive_max_min=20,
                trip_drive_m_per_min=500.0)
    return SimpleNamespace(**{**base, **over})


def _rack(db, lat, lon, **tags):
    db.conn.execute("INSERT INTO osm_places VALUES ('bike_parking', ?, ?, ?, NULL, ?, "
                    "'2026-10-26T00:00:00+00:00')",
                    (f"node/{abs(hash((lat, lon)))}", lat, lon,
                     json.dumps({"amenity": "bicycle_parking", **tags})))
    db.commit()


def _planner(db, agencies=None):
    return LivePlanner(db, cfg=LiveSettings(window_s=3600), agencies=agencies or {}, now=NOW)


def _access(db, planner, **kw):
    rules = BikeRules(db, planner.agencies, TZ, planner.today)
    return Access(planner, _settings(), rules=rules, **kw)


def test_bike_and_park_reaches_a_stop_too_far_to_walk(net):
    _rack(net, STOP_A[0] - 0.0003, STOP_A[1], capacity="8")       # ~35 m from stop A
    p = _planner(net)
    assert p.plan(HOME, WORK)["outcome"] == "no_stops"            # nothing within a walk
    (opt,) = [o for o in plan_modes(p, _access(net, p), HOME, WORK, {"bike"})
              if o["mode"] == "bike_park"][:1]
    bike, walk, ride, last = opt["legs"]
    assert bike["mode"] == "bike" and bike["park"] and bike["to"]["capacity"] == "8"
    assert bike["fixed_s"] == 60 and 10 * 60 < bike["duration_s"] <= 15 * 60 + 60
    assert walk["mode"] == "walk" and walk["to"]["name"] == "Stop A"
    assert ride["mode"] == "ride" and last["mode"] == "walk"
    assert opt["access"] == {"origin": "bike", "destination": "walk"}
    assert opt["id"].startswith("bike_park:")
    # The walking legs only: the bike ride isn't walking.
    assert opt["walk_s"] == walk["duration_s"] + last["duration_s"]


def test_no_bike_parking_no_bike_and_park(net):
    p = _planner(net)
    assert not [o for o in plan_modes(p, _access(net, p), HOME, WORK, {"bike"})
                if o["mode"] == "bike_park"]


def test_bike_on_board_follows_the_agency_rule(net):
    agencies = {"bus": {"name": "Bus", "bikes": {"allowed": True, "how": "rack",
                                                 "rules": "Two bikes per rack.",
                                                 "source": "https://example.org/bikes"}}}
    p = _planner(net, agencies)
    opts = [o for o in plan_modes(p, _access(net, p), HOME, WORK, {"bike"})
            if o["mode"] == "bike_board"]
    assert opts
    first, ride, last = opts[0]["legs"]
    assert first["mode"] == "bike" and last["mode"] == "bike"
    assert ride["bike"] == {"how": "rack", "rules": "Two bikes per rack.",
                            "source": "https://example.org/bikes"}
    assert opts[0]["access"] == {"origin": "bike", "destination": "bike"}


def test_bike_on_board_uses_gtfs_when_the_agency_says_nothing(net):
    p = _planner(net, {"bus": {"name": "Bus"}})
    assert not [o for o in plan_modes(p, _access(net, p), HOME, WORK, {"bike"})
                if o["mode"] == "bike_board"]
    net.conn.execute("UPDATE gtfs_trips SET bikes_allowed = 1 WHERE trip_id = 't2'")
    net.conn.execute("UPDATE gtfs_trips SET bikes_allowed = 2 WHERE trip_id = 't1'")
    net.commit()
    p = _planner(net, {"bus": {"name": "Bus"}})
    opts = [o for o in plan_modes(p, _access(net, p), HOME, WORK, {"bike"})
            if o["mode"] == "bike_board"]
    assert [o["legs"][1]["trip_id"] for o in opts] == ["t2"]


def test_bike_on_board_not_during_rush_hour(net):
    rush = {"allowed": True, "how": "inside",
            "not_during": [{"days": "weekdays", "start": "08:00", "end": "08:30"}]}
    p = _planner(net, {"bus": {"name": "Bus", "bikes": rush}})
    opts = [o for o in plan_modes(p, _access(net, p), HOME, WORK, {"bike"})
            if o["mode"] == "bike_board"]
    assert [o["legs"][1]["trip_id"] for o in opts] == ["t2"]       # 08:40, after the rule


def test_bike_on_board_never_when_the_agency_says_no(net):
    net.conn.execute("UPDATE gtfs_trips SET bikes_allowed = 1")
    net.commit()
    p = _planner(net, {"bus": {"name": "Bus", "bikes": {"allowed": False}}})
    assert not [o for o in plan_modes(p, _access(net, p), HOME, WORK, {"bike"})
                if o["mode"] == "bike_board"]


def test_drive_to_a_park_and_ride_lot(net):
    far = Point(38.8500, -77.0300, "Far away")                     # ~5.5 km south of A
    lot = {"id": "lot-a", "operator": "County", "kind": "station", "name": "A Lot",
           "lat": STOP_A[0] - 0.001, "lon": STOP_A[1], "available": True, "spaces": 300,
           "cost": "Free", "source": "https://example.org/lot"}
    p = _planner(net)
    (opt, *_) = plan_modes(p, _access(net, p, lots=[lot]), far, WORK, {"drive"})
    drive, walk, ride, _end = opt["legs"]
    assert opt["mode"] == "drive_transit" and drive["mode"] == "drive"
    assert drive["to"]["name"] == "A Lot" and drive["to"]["cost"] == "Free"
    assert drive["fixed_s"] == 180 and walk["to"]["name"] == "Stop A"
    assert opt["access"]["origin"] == "drive"


def test_drive_lot_out_of_reach_is_skipped(net):
    farther = Point(38.7500, -77.0300, "Farther")                  # ~17 km: > 20 min
    lot = {"id": "lot-a", "operator": "County", "kind": "station", "name": "A Lot",
           "lat": STOP_A[0], "lon": STOP_A[1], "available": True, "spaces": 300}
    p = _planner(net)
    assert plan_modes(p, _access(net, p, lots=[lot]), farther, WORK, {"drive"}) == []


class FakeBikeshare:
    available = True

    def __init__(self, stations):
        self.stations = stations

    def stations_near(self, lat, lon, radius, need=None):
        from transit_mcp.ingest.gtfs.clusters import haversine_m
        out = []
        for s in self.stations:
            d = haversine_m(lat, lon, s["lat"], s["lon"])
            if d <= radius and (need != "bike" or s["bikes"]) and (need != "dock" or s["docks"]):
                out.append({**s, "distance_m": round(d)})
        return sorted(out, key=lambda s: s["distance_m"])


STATIONS = [
    {"station_id": "h", "name": "Home Station", "lat": HOME.lat + 0.0005, "lon": HOME.lon,
     "bikes": 4, "ebikes": 1, "docks": 6},
    {"station_id": "a", "name": "A Station", "lat": STOP_A[0] - 0.0005, "lon": STOP_A[1],
     "bikes": 0, "ebikes": 0, "docks": 9},
]


def test_bikeshare_to_the_stop(net):
    p = _planner(net)
    access = _access(net, p, bikeshare=FakeBikeshare(STATIONS))
    (opt, *_) = plan_modes(p, access, HOME, WORK, {"bikeshare"})
    assert opt["mode"] == "bikeshare_transit"
    modes = [leg["mode"] for leg in opt["legs"]]
    assert modes[:4] == ["walk", "bikeshare", "walk", "ride"]
    share = opt["legs"][1]
    assert share["from"]["name"] == "Home Station" and share["from"]["bikes"] == 4
    assert share["to"]["name"] == "A Station" and share["to"]["docks"] == 9


def test_no_bikes_at_the_station_no_bikeshare(net):
    empty = [{**STATIONS[0], "bikes": 0}, STATIONS[1]]
    p = _planner(net)
    assert plan_modes(p, _access(net, p, bikeshare=FakeBikeshare(empty)), HOME, WORK,
                      {"bikeshare"}) == []


def test_bike_the_whole_way_only_within_15_minutes(net):
    p = _planner(net)
    near = Point(38.8920, -77.0300, "Near")                         # ~1.1 km from HOME
    (opt,) = bike_only(_access(net, p), HOME, near, 1000, {"bike"})
    assert opt["door_to_door"] and opt["mode"] == "bike" and opt["id"] == "bike"
    assert opt["legs"][0]["mode"] == "bike" and opt["arrive_at"] - 1000 <= 15 * 60
    assert bike_only(_access(net, p), HOME, WORK, 1000, {"bike"}) == []   # 5.4 km


def test_prune_drops_options_transit_beats_and_late_ones():
    transit = [{"arrive_at": 1000, "walk_s": 300}]
    extra = [{"arrive_at": 1100, "walk_s": 400, "id": "worse"},      # later, more walking
             {"arrive_at": 1100, "walk_s": 100, "id": "less walking"},
             {"arrive_at": 900, "walk_s": 900, "id": "sooner"},
             {"arrive_at": 900 + 31 * 60, "walk_s": 0, "id": "too late"}]
    assert [o["id"] for o in prune(transit, extra)] == ["less walking", "sooner"]


def test_merge_puts_the_best_of_each_kind_first():
    t = [{"id": "t1", "arrive_at": 5}, {"id": "t2", "arrive_at": 6}]
    extra = [{"id": "d1", "mode": "drive_transit", "arrive_at": 3},
             {"id": "b2", "mode": "bike_board", "arrive_at": 9},
             {"id": "b1", "mode": "bike", "arrive_at": 4}]
    assert [o["id"] for o in merge_options(t, extra)] == ["t1", "b1", "d1", "t2", "b2"]


def test_osm_rows_skip_private_and_unplaced():
    rows = osm._elements_to_rows("bike_parking", [
        {"type": "node", "id": 1, "lat": 38.9, "lon": -77.0, "tags": {"capacity": "4"}},
        {"type": "way", "id": 2, "center": {"lat": 38.91, "lon": -77.01}, "tags": {}},
        {"type": "node", "id": 3, "lat": 38.9, "lon": -77.0, "tags": {"access": "private"}},
        {"type": "relation", "id": 4, "tags": {}}], "2026-10-26")
    assert [r[1] for r in rows] == ["node/1", "way/2"]


def test_osm_refresh_keeps_last_copy_on_failure(tmp_db, monkeypatch):
    settings = SimpleNamespace(osm_refresh_days=7, overpass_urls=[])
    calls = []

    def fake_fetch(settings, kind, http=None):
        calls.append(kind)
        if kind == "park_ride":
            raise RuntimeError("busy")
        return [{"type": "node", "id": 9, "lat": 38.9, "lon": -77.0, "tags": {}}]

    monkeypatch.setattr(osm, "fetch", fake_fetch)
    out = osm.refresh(tmp_db, settings)
    assert out["bike_parking"] == 1 and out["status"] == "partial"
    assert osm.refresh(tmp_db, settings)["status"] in ("fresh", "partial")
    near = osm.places_near(tmp_db, "bike_parking", 38.9001, -77.0, 50)
    assert near and near[0]["osm_id"] == "node/9"


def test_routed_bike_leg_before_the_first_ride_moves_the_leave_time():
    opt = {"leave_at": 1000, "wait_s": 120, "arrive_at": 5000, "walk_s": 60,
           "duration_s": 4000,
           "legs": [{"mode": "bike", "duration_s": 660, "fixed_s": 60},
                    {"mode": "walk", "duration_s": 60},
                    {"mode": "ride"}, {"mode": "walk", "duration_s": 0}]}
    apply_walk(opt, 0, {"routed": True, "duration_s": 700}, now=0)
    assert opt["legs"][0]["duration_s"] == 760            # routed ride + locking the bike
    assert opt["leave_at"] == 900 and opt["wait_s"] == 20
    assert opt["walk_s"] == 60                            # biking isn't walking
