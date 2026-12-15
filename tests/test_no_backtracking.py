"""No doubling back on a bus, train, bike or car unless there's no other way.

A rider at Stadium-Armory going downtown was offered the Silver Line two stops east to
Capitol Heights, then a Blue Line train back west through Stadium-Armory.

Made-up lines on the network of test_live_planner.py (Monday 2026-10-26, 08:00):

    metro:  W ─────────── S ── E      S near START, W near END_WEST, E 3.5 km east
    bus:    V ─────────── A           A near START, V near END_WEST
"""

from __future__ import annotations

import pytest

from tests.test_live_planner import END_DIRECT, NOW, START, _trip
from tests.test_live_planner import net as net  # noqa: F401 - fixture
from transit_mcp.planning.live import BACKTRACK_FREE_M, LivePlanner, LiveSettings, Point

END_WEST = Point(38.9000, -77.0700, "West end")


@pytest.fixture
def line(net):  # noqa: F811
    net.conn.executemany("INSERT INTO gtfs_stops (feed_id, stop_id, name, lat, lon) "
                         "VALUES (?, ?, ?, ?, ?)",
                         [("metro", "S", "Station S", 38.9008, -77.0300),
                          ("metro", "E", "Station E", 38.9000, -76.9900),
                          ("metro", "W", "Station W", 38.9005, -77.0700),
                          ("bus", "V", "Stop V", 38.8998, -77.0698)])
    net.conn.execute("INSERT INTO gtfs_calendar (feed_id, service_id, monday, tuesday, "
                     "wednesday, thursday, friday, start_date, end_date) VALUES "
                     "('metro', 'WK', 1, 1, 1, 1, 1, '20260101', '20271231')")
    net.conn.executemany("INSERT INTO gtfs_routes (feed_id, route_id, short_name, "
                         "route_type) VALUES (?, ?, ?, 1)",
                         [("metro", "SV", "Silver"), ("metro", "BL", "Blue")])
    # East from S, then an express west that runs through S without stopping.
    _trip(net, "metro", "east", "SV", "WK", [("S", "08:05:00"), ("E", "08:12:00")])
    _trip(net, "metro", "express", "BL", "WK", [("E", "08:14:00"), ("W", "08:30:00")])
    net.commit()
    return net


def _plan(db):
    p = LivePlanner(db, cfg=LiveSettings(), now=NOW, airports=())
    return p, p.plan(START, END_WEST)


def test_doubling_back_is_offered_when_there_is_no_other_way(line):
    p, res = _plan(line)
    (opt,) = res["options"]
    assert opt["id"] == "metro:east|metro:express"


def test_a_trip_that_does_not_double_back_wins_even_if_slower(line):
    # A slow bus straight west from the corner: 20 minutes later than the
    # out-and-back, but it never goes the wrong way.
    _trip(line, "bus", "slow", "R1", "WK", [("A", "08:06:00"), ("V", "08:50:00")])
    line.commit()
    p, res = _plan(line)
    assert [o["id"] for o in res["options"]] == ["bus:slow"]


def test_how_far_a_trip_doubles_back(line):
    line.conn.execute("INSERT INTO gtfs_routes (feed_id, route_id, short_name, route_type) "
                      "VALUES ('metro', 'OR', 'Orange', 1)")
    _trip(line, "metro", "west", "OR", "WK", [("E", "08:14:00"), ("S", "08:21:00"),
                                              ("W", "08:30:00")])
    line.commit()
    p, _ = _plan(line)
    trips = {tuple(r.trip_id for r in c.rides): c
             for c in p._one_transfer(p.ends["origin"], p.ends["destination"])}
    # S to E is about 3.5 km: both westbound trains go all of it back.
    for key in (("east", "express"), ("east", "west")):
        assert 3300 < p._backtrack_m(trips[key]) < 3700
    (direct,) = [c for c in p._direct(p.ends["origin"], p.ends["destination"])
                 if c.rides[0].trip_id == "west"]
    assert p._backtrack_m(direct) == 0



def test_a_short_way_back_on_a_long_trip_does_not_count(line):
    # S to E and back is about 3.5 km: doubling back on a trip across town...
    p, _ = _plan(line)
    (c,) = p._one_transfer(p.ends["origin"], p.ends["destination"])
    assert p._backtrack_m(c) > 3300
    # ...but under a fifth of the way on a trip of 20 km or more (riding back to the
    # station nearest home, say), so it doesn't count there.
    p._destination = Point(38.9000, -77.2800, "About 22 km west")
    c.backtrack_m = None
    assert p._backtrack_m(c) == 0

def test_onward_in_the_same_direction_does_not_count(line):
    line.conn.execute("INSERT INTO gtfs_stops (feed_id, stop_id, name, lat, lon) VALUES "
                      "('metro', 'F', 'Station F', 38.9000, -76.9500)")
    _trip(line, "metro", "on", "BL", "WK", [("E", "08:14:00"), ("F", "08:20:00")])
    line.commit()
    p = LivePlanner(line, cfg=LiveSettings(), now=NOW, airports=())
    res = p.plan(START, Point(38.9000, -76.9505, "Far east"))
    assert [o["id"] for o in res["options"]] == ["metro:east|metro:on"]
    c = p._one_transfer(p.ends["origin"], p.ends["destination"])[0]
    assert p._backtrack_m(c) == 0 < BACKTRACK_FREE_M


# -- The next trip that goes straight there, when nothing in the window does ------------
# (An infrequent bus, say: the planner otherwise finds a roundabout way to catch it.)

def _epoch(day: int, hhmm: str) -> int:
    h, m = map(int, hhmm.split(":"))
    return int(NOW.replace(day=day, hour=h, minute=m).timestamp())


def test_a_later_trip_that_goes_straight_there_is_shown_alone(line):
    # The straight bus west runs only at 11:30, hours after the out-and-back.
    _trip(line, "bus", "late", "R1", "WK", [("A", "11:30:00"), ("V", "12:10:00")])
    line.commit()
    p, res = _plan(line)
    (opt,) = res["options"]
    assert opt["id"] == "bus:late"
    assert res["notice"] == "The next trip leaves at 11:29 AM."


def test_the_next_trip_can_be_tomorrow(net):  # noqa: F811
    # Only an early bus: today's has left, so the next one is tomorrow's.
    _trip(net, "bus", "early", "R1", "WK", [("A", "07:00:00"), ("C", "07:10:00")])
    net.commit()
    res = LivePlanner(net, cfg=LiveSettings(), now=NOW, airports=()).plan(START, END_DIRECT)
    (opt,) = res["options"]
    assert opt["leave_at"] == _epoch(27, "06:59")
    assert res["notice"] == ("No trips in the next 60 minutes. "
                             "The next trip leaves tomorrow at 6:59 AM.")
    # Not asked for (the arrive-by planner): only the window from now.
    res = LivePlanner(net, cfg=LiveSettings(), now=NOW, airports=()).plan(
        START, END_DIRECT, next_trip=False)
    assert res["options"] == [] and res["notice"].startswith("No trips in the next 60 minutes")


def test_the_search_stops_after_the_next_service_day(net):  # noqa: F811
    _trip(net, "bus", "early", "R1", "WK", [("A", "07:00:00"), ("C", "07:10:00")])
    net.commit()
    friday = NOW.replace(day=30)          # weekday service only: nothing on Saturday
    res = LivePlanner(net, cfg=LiveSettings(), now=friday, airports=()).plan(START, END_DIRECT)
    assert res["options"] == []
    assert res["notice"] == "No trips from stops near you through Saturday."


def test_when_every_trip_doubles_back_the_roundabout_one_loses(line):
    # Z is east, but only a bus from the west end (V) goes there, back past S. In the
    # window the only way to catch it is east to E, an express back west, then the bus;
    # an hour later the plain way (straight west to W, then the bus) doubles back less.
    line.conn.executemany("INSERT INTO gtfs_stops (feed_id, stop_id, name, lat, lon) "
                          "VALUES (?, ?, ?, ?, ?)",
                          [("bus", "Z", "Stop Z", 38.9000, -76.9500)])
    line.conn.execute("INSERT INTO gtfs_routes (feed_id, route_id, short_name, route_type) "
                      "VALUES ('metro', 'OR', 'Orange', 1)")
    _trip(line, "bus", "q1", "R1", "WK", [("V", "08:35:00"), ("Z", "09:30:00")])
    _trip(line, "metro", "west", "OR", "WK", [("S", "09:20:00"), ("W", "09:30:00")])
    _trip(line, "bus", "q2", "R1", "WK", [("V", "09:40:00"), ("Z", "10:35:00")])
    line.commit()
    p = LivePlanner(line, cfg=LiveSettings(), now=NOW, airports=())
    res = p.plan(START, Point(38.9000, -76.9505, "Z"))
    assert [o["id"] for o in res["options"]] == ["metro:west|bus:q2"]
    assert res["notice"] == "The next trip leaves at 9:18 AM."


def test_a_dropped_option_s_later_trains_do_not_hide_the_one_kept(line):
    # Every way to Z doubles back to the bus at V. From station M (a long walk west) the
    # train goes back less than from S, so the S trains are dropped, and the later S train
    # (a shorter walk, the same bus) must not then rule out the trip from M as well.
    line.conn.executemany("INSERT INTO gtfs_stops (feed_id, stop_id, name, lat, lon) "
                          "VALUES (?, ?, ?, ?, ?)",
                          [("bus", "Z", "Stop Z", 38.9000, -76.9500),
                           ("metro", "M", "Station M", 38.9002, -77.0440)])
    line.conn.executemany("INSERT INTO gtfs_routes (feed_id, route_id, short_name, "
                          "route_type) VALUES ('metro', ?, ?, 1)",
                          [("OR", "Orange"), ("GR", "Green")])
    _trip(line, "metro", "m1", "OR", "WK", [("M", "08:25:00"), ("W", "08:31:00")])
    _trip(line, "metro", "s1", "GR", "WK", [("S", "08:24:00"), ("W", "08:32:00")])
    _trip(line, "metro", "s2", "GR", "WK", [("S", "08:28:00"), ("W", "08:36:00")])
    _trip(line, "bus", "q1", "R1", "WK", [("V", "08:40:00"), ("Z", "09:35:00")])
    line.commit()
    p = LivePlanner(line, cfg=LiveSettings(), now=NOW, airports=())
    res = p.plan(START, Point(38.9000, -76.9505, "Z"), next_trip=False)
    assert [o["id"] for o in res["options"]] == ["metro:m1|bus:q1"]


# -- Leave later for the same bus, rather than wait long or walk to a far station ------

def _west_bus(line, far_station: bool):
    """A bus from V (by W) at 09:30 west to Zw. Trains from S (by the start) to W every
    5 minutes from 08:05 (the search sees the next few) and at 09:18; with
    ``far_station``, a train from M (a 21-minute walk) at 09:16."""
    line.conn.executemany("INSERT INTO gtfs_stops (feed_id, stop_id, name, lat, lon) "
                          "VALUES (?, ?, ?, ?, ?)",
                          [("bus", "Zw", "Stop Zw", 38.9000, -77.1000),
                           ("metro", "M", "Station M", 38.9002, -77.0440)])
    line.conn.executemany("INSERT INTO gtfs_routes (feed_id, route_id, short_name, "
                          "route_type) VALUES ('metro', ?, ?, 1)",
                          [("OR", "Orange"), ("GR", "Green")])
    for i, dep in enumerate(("08:05", "08:10", "08:15", "08:20", "09:18")):
        h, m = map(int, dep.split(":"))
        _trip(line, "metro", f"g{i}", "GR", "WK",
              [("S", f"{dep}:00"), ("W", f"{h:02d}:{m + 6:02d}:00")])
    if far_station:
        _trip(line, "metro", "m1", "OR", "WK", [("M", "09:16:00"), ("W", "09:22:00")])
    _trip(line, "bus", "qw", "R1", "WK", [("V", "09:30:00"), ("Zw", "09:45:00")])
    line.commit()
    p = LivePlanner(line, cfg=LiveSettings(), now=NOW, airports=())
    return p.plan(START, Point(38.9000, -77.0995, "Zw"))


def test_a_long_wait_becomes_leaving_later(line):
    res = _west_bus(line, far_station=False)
    assert res["options"][0]["id"] == "metro:g4|bus:qw"
    assert res["notice"].startswith("Leaving sooner means a long wait along the way. "
                                    "This trip leaves at 9:1")


def test_the_near_station_s_later_train_beats_a_walk_to_a_far_one(line):
    # Only the train from M (a long walk) makes the bus with a short wait among the
    # departures first searched; the later train from S, by the start, makes it too.
    res = _west_bus(line, far_station=True)
    assert res["options"][0]["id"] == "metro:g4|bus:qw"
