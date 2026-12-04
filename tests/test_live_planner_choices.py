"""Which options the leave-now planner offers: close stops first, Metro lines that share
track as one choice, and nothing that's worse on every count (Monday 08:00 Eastern).

    bus feed (route 10):  FAR ── NEAR ── END        FAR ~430 m from START, NEAR ~30 m
    metro feed:           P (~60 m) ── Q (~60 m from END), lines BL, OR, SV
"""

from __future__ import annotations

from datetime import datetime
from zoneinfo import ZoneInfo

import pytest

from transit_mcp.ingest.gtfs.clusters import build_clusters
from transit_mcp.planning.live import LivePlanner, LiveSettings, Point

TZ = ZoneInfo("America/New_York")
NOW = datetime(2026, 10, 26, 8, 0, tzinfo=TZ)
START = Point(38.9000, -77.0300, "Start")
END = Point(38.9300, -77.0300, "End")


def _trip(db, feed, trip_id, route, calls, headsign=None):
    db.conn.execute("INSERT INTO gtfs_trips (feed_id, trip_id, route_id, service_id, headsign) "
                    "VALUES (?, ?, ?, 'WK', ?)", (feed, trip_id, route,
                                                  headsign or f"to {calls[-1][0]}"))
    db.conn.executemany(
        "INSERT INTO gtfs_stop_times (feed_id, trip_id, stop_id, stop_sequence, "
        "arrival_time, departure_time) VALUES (?, ?, ?, ?, ?, ?)",
        [(feed, trip_id, stop, i + 1, t, t) for i, (stop, t) in enumerate(calls)])


@pytest.fixture
def net(tmp_db):
    db = tmp_db
    db.conn.executemany("INSERT INTO gtfs_stops (feed_id, stop_id, name, lat, lon) "
                        "VALUES (?, ?, ?, ?, ?)", [
                            ("bus", "FAR", "Far stop", 38.8970, -77.0280),
                            ("bus", "NEAR", "Near stop", 38.9002, -77.0301),
                            ("bus", "END", "End stop", 38.9302, -77.0301),
                            ("metro", "P", "Station P", 38.9005, -77.0303),
                            ("metro", "Q", "Station Q", 38.9295, -77.0303)])
    for feed in ("bus", "metro"):
        db.conn.execute("INSERT INTO gtfs_calendar (feed_id, service_id, monday, tuesday, "
                        "wednesday, thursday, friday, start_date, end_date) VALUES "
                        "(?, 'WK', 1, 1, 1, 1, 1, '20260101', '20271231')", (feed,))
    db.conn.executemany("INSERT INTO gtfs_routes (feed_id, route_id, short_name, long_name, "
                        "color, route_type) VALUES (?, ?, ?, ?, ?, ?)", [
                            ("bus", "R10", "10", None, "C8102E", 3),
                            ("metro", "BL", "BL", "Blue", "0076A8", 1),
                            ("metro", "OR", "OR", "Orange", "ED8B00", 1),
                            ("metro", "SV", "SV", "Silver", "919D9D", 1)])
    db.commit()
    return db


def plan(db, **cfg):
    build_clusters(db)
    return LivePlanner(db, cfg=LiveSettings(**cfg), now=NOW).plan(START, END)


def test_the_same_bus_is_boarded_at_the_closer_stop(net):
    # The bus passes the far stop first; the rider shouldn't walk there to catch it.
    _trip(net, "bus", "t1", "R10", [("FAR", "08:08:00"), ("NEAR", "08:12:00"),
                                     ("END", "08:30:00")])
    (opt,) = plan(net)["options"]
    assert opt["legs"][1]["board"]["name"] == "Near stop"


def test_the_close_stop_comes_before_an_earlier_bus_from_a_far_one(net):
    _trip(net, "bus", "early", "R10", [("FAR", "08:09:00"), ("END", "08:26:00")])
    _trip(net, "bus", "next", "R10", [("NEAR", "08:12:00"), ("END", "08:30:00")])
    (opt,) = plan(net)["options"]
    assert opt["legs"][1]["board"]["name"] == "Near stop" and opt["id"] == "bus:next"


def test_a_far_stop_is_used_when_nothing_close_can_be_caught(net):
    _trip(net, "bus", "early", "R10", [("FAR", "08:09:00"), ("END", "08:26:00")])
    _trip(net, "bus", "gone", "R10", [("NEAR", "07:58:00"), ("END", "08:16:00")])
    (opt,) = plan(net)["options"]
    assert opt["legs"][1]["board"]["name"] == "Far stop"


def test_metro_lines_on_the_same_track_are_one_option_listing_each_train(net):
    _trip(net, "metro", "o1", "OR", [("P", "08:04:00"), ("Q", "08:14:00")], "Vienna")
    _trip(net, "metro", "s1", "SV", [("P", "08:06:00"), ("Q", "08:16:00")], "Ashburn")
    _trip(net, "metro", "b1", "BL", [("P", "08:08:00"), ("Q", "08:18:00")], "Franconia")
    (opt,) = plan(net)["options"]
    ride = opt["legs"][1]
    assert ride["route_id"] == "OR"
    assert [(a["route_id"], a["headsign"]) for a in ride["also"]] == [
        ("SV", "Ashburn"), ("BL", "Franconia")]
    assert ride["also"][0]["board_expected"] - ride["board"]["expected"] == 120


def test_lumping_metro_lines_leaves_room_for_a_bus(net):
    for i, line in enumerate(("OR", "SV", "BL")):
        _trip(net, "metro", f"m{i}", line, [("P", f"08:0{4 + 2 * i}:00"),
                                            ("Q", f"08:{14 + 2 * i}:00")])
    _trip(net, "bus", "bus", "R10", [("NEAR", "08:10:00"), ("END", "08:22:00")])
    opts = plan(net, max_options=2)["options"]
    assert [o["legs"][1]["route_id"] for o in opts] == ["OR", "R10"]


def test_an_option_worse_on_every_count_is_dropped(net):
    # From the far stop: leaves earlier, arrives later and walks more than the bus near by.
    net.conn.execute("UPDATE gtfs_stops SET lat = 38.8968, lon = -77.0270 WHERE stop_id = 'P'")
    _trip(net, "metro", "o1", "OR", [("P", "08:08:00"), ("Q", "08:30:00")])
    _trip(net, "bus", "bus", "R10", [("NEAR", "08:07:00"), ("END", "08:22:00")])
    opts = plan(net)["options"]
    assert [o["legs"][1]["route_id"] for o in opts] == ["R10"]


def test_the_assistant_hears_about_the_other_trains_too(net):
    from transit_mcp.planning.describe import brief_option

    _trip(net, "metro", "o1", "OR", [("P", "08:04:00"), ("Q", "08:14:00")], "Vienna")
    _trip(net, "metro", "b1", "BL", [("P", "08:08:00"), ("Q", "08:18:00")], "Franconia")
    (opt,) = plan(net)["options"]
    (ride,) = [s for s in brief_option(opt, TZ)["steps"] if "toward Vienna" in s]
    assert "any of these also goes: BL toward Franconia at 8:08" in ride


def _stop(db, feed, stop_id, name, lat, lon):
    db.conn.execute("INSERT INTO gtfs_stops (feed_id, stop_id, name, lat, lon) "
                    "VALUES (?, ?, ?, ?, ?)", (feed, stop_id, name, lat, lon))


def test_the_closer_stop_wins_even_when_the_other_departs_sooner(net):
    # Stop X (~170 m, about 3 min) has a bus in 5 minutes; the stop outside in 10.
    _stop(net, "bus", "X", "Stop X", 38.9015, -77.0300)
    _trip(net, "bus", "from_x", "R10", [("X", "08:05:00"), ("END", "08:22:00")])
    _trip(net, "bus", "from_near", "R10", [("NEAR", "08:10:00"), ("END", "08:28:00")])
    (opt,) = plan(net)["options"]
    assert opt["legs"][1]["board"]["name"] == "Near stop" and opt["id"] == "bus:from_near"


def test_options_from_the_closest_stops_are_listed_first(net):
    # A different route from a stop down the street leaves sooner and arrives sooner,
    # but the train from the station outside is listed first.
    _stop(net, "bus2", "X", "Stop X", 38.9015, -77.0300)
    _stop(net, "bus2", "E2", "End 2", 38.9301, -77.0300)
    net.conn.execute("INSERT INTO gtfs_calendar (feed_id, service_id, monday, start_date, "
                     "end_date) VALUES ('bus2', 'WK', 1, '20260101', '20271231')")
    net.conn.execute("INSERT INTO gtfs_routes (feed_id, route_id, short_name, route_type) "
                     "VALUES ('bus2', 'R20', '20', 3)")
    _trip(net, "bus2", "quick", "R20", [("X", "08:05:00"), ("E2", "08:15:00")])
    _trip(net, "metro", "o1", "OR", [("P", "08:10:00"), ("Q", "08:22:00")])
    opts = plan(net)["options"]
    assert [o["legs"][1]["route_id"] for o in opts] == ["OR", "R20"]


def test_a_long_walk_to_start_is_dropped_when_a_stop_is_close(net):
    _stop(net, "bus", "FARAWAY", "Far away", 38.8900, -77.0300)        # ~1.1 km, 20 min
    _trip(net, "bus", "far", "R10", [("FARAWAY", "08:21:00"), ("END", "08:24:00")])
    _trip(net, "metro", "o1", "OR", [("P", "08:10:00"), ("Q", "08:40:00")])
    opts = plan(net)["options"]
    assert [o["legs"][1]["route_id"] for o in opts] == ["OR"]


def test_a_long_walk_is_still_offered_when_nothing_is_close(net):
    _stop(net, "bus", "FARAWAY", "Far away", 38.8900, -77.0300)
    _trip(net, "bus", "far", "R10", [("FARAWAY", "08:21:00"), ("END", "08:24:00")])
    (opt,) = plan(net)["options"]
    assert opt["legs"][1]["board"]["name"] == "Far away"
