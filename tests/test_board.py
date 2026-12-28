"""Metrorail departure boards (planning/board.py) on a tiny made-up timetable.

    Monday 2026-10-26, 08:00 Eastern. Stadium-Armory (STN_D08) has one center platform;
    L'Enfant Plaza (STN_D03_F03) has two, so its board is split by platform.
"""

from __future__ import annotations

from datetime import datetime
from zoneinfo import ZoneInfo

import pytest

from transit_mcp.planning import board as B

TZ = ZoneInfo("America/New_York")
NOW = datetime(2026, 10, 26, 8, 0, tzinfo=TZ)

STOPS = [  # stop_id, name, location_type, parent
    ("STN_D08", "Stadium-Armory", 1, None),
    ("PF_D08_C", "Stadium-Armory, Blue/Orange/Silver Line Center Platform", 0, "STN_D08"),
    ("STN_D07", "Potomac Av", 1, None),
    ("PF_D07_C", "Potomac Av, Blue/Orange/Silver Line Center Platform", 0, "STN_D07"),
    ("STN_D03_F03", "L'Enfant Plaza", 1, None),
    ("PF_D03_C", "L'Enfant Plaza, Blue/Orange/Silver Line Center Platform", 0, "STN_D03_F03"),
    ("PF_F03_1", "L'Enfant Plaza, Green/Yellow Line Track 1 Platform", 0, "STN_D03_F03"),
    ("STN_C02", "McPherson Sq", 1, None),
    ("STN_A02", "Farragut North", 1, None),
    ("STN_C03", "Farragut West", 1, None),
    ("STN_C10", "Ronald Reagan Washington National Airport", 1, None),
]


def _trip(db, trip_id, route, headsign, calls, service="WK"):
    db.conn.execute("INSERT INTO gtfs_trips (feed_id, trip_id, route_id, service_id, headsign) "
                    "VALUES ('wmata', ?, ?, ?, ?)", (trip_id, route, service, headsign))
    db.conn.executemany(
        "INSERT INTO gtfs_stop_times (feed_id, trip_id, stop_id, stop_sequence, arrival_time, "
        "departure_time) VALUES ('wmata', ?, ?, ?, ?, ?)",
        [(trip_id, s, i + 1, t, t) for i, (s, t) in enumerate(calls)])


@pytest.fixture
def net(tmp_db):
    db = tmp_db
    db.conn.executemany("INSERT INTO gtfs_stops (feed_id, stop_id, name, lat, lon, location_type, "
                        "parent_station) VALUES ('wmata', ?, ?, 38.89, -76.98, ?, ?)", STOPS)
    db.conn.execute("INSERT INTO gtfs_calendar (feed_id, service_id, monday, tuesday, wednesday, "
                    "thursday, friday, start_date, end_date) VALUES ('wmata', 'WK', 1, 1, 1, 1, "
                    "1, '20260101', '20271231')")
    db.conn.executemany("INSERT INTO gtfs_routes (feed_id, route_id, short_name, long_name, color, "
                        "text_color, route_type) VALUES ('wmata', ?, ?, ?, ?, ?, 1)",
                        [("ORANGE", "O", "Orange", "ED8B00", "FFFFFF"),
                         ("BLUE", "B", "Blue", "009CDE", "FFFFFF"),
                         ("GREEN", "G", "Green", "00B140", "FFFFFF")])
    db.commit()
    return db


class FreeLive:
    """The direct feed: free to ask; one train runs 3 minutes late, one is cancelled."""

    def __init__(self, late=(), cancelled=()):
        self.late, self.cancelled = set(late), set(cancelled)

    def available(self):
        return True

    def free(self, feed, stop_id):
        return True

    def lookup(self, feed, stop_id, trip_id, seq, sched, day):
        if trip_id in self.cancelled:
            return {"dep_s": None, "delay": None, "live": True, "cancelled": True}, 0
        if trip_id in self.late:
            return {"dep_s": sched + 180, "delay": None, "live": True, "cancelled": False}, 0
        return None, 0


def test_find_station_by_what_riders_type(net):
    names = lambda q: [s["name"] for s in B.find_station(net, q)]  # noqa: E731
    assert names("Stadium-Armory") == names("stadium armory station") == ["Stadium-Armory"]
    assert names("stadium armory metro") == ["Stadium-Armory"]
    assert names("McPherson Square") == ["McPherson Sq"]
    assert names("Potomac Avenue") == ["Potomac Av"]
    assert names("lenfant plaza") == ["L'Enfant Plaza"]
    assert names("DCA") == ["Ronald Reagan Washington National Airport"]
    assert names("reagan airport") == ["Ronald Reagan Washington National Airport"]
    assert sorted(names("Farragut")) == ["Farragut North", "Farragut West"]
    assert names("Stadum Armory") == ["Stadium-Armory"]       # a typo
    assert names("Narnia") == []


def test_board_lists_departures_soonest_first_without_trains_ending_here(net):
    _trip(net, "t1", "ORANGE", "Vienna", [("PF_D07_C", "08:02:00"), ("PF_D08_C", "08:04:00"),
                                          ("PF_D03_C", "08:12:00")])
    _trip(net, "t2", "BLUE", "Downtown Largo", [("PF_D03_C", "07:50:00"),
                                                 ("PF_D08_C", "08:01:00"), ("PF_D07_C", "08:03:00")])
    _trip(net, "ends", "ORANGE", "Stadium-Armory", [("PF_D07_C", "08:00:00"),
                                                     ("PF_D08_C", "08:02:00")])
    _trip(net, "gone", "BLUE", "Downtown Largo", [("PF_D08_C", "07:55:00"), ("PF_D07_C", "07:58:00")])
    _trip(net, "far", "BLUE", "Downtown Largo", [("PF_D08_C", "09:30:00"), ("PF_D07_C", "09:33:00")])
    b = B.board(net, "STN_D08", now=NOW)
    (plat,) = b["platforms"]
    assert plat["label"] == "Blue/Orange/Silver Line" and plat["later"] is False
    deps = plat["departures"]
    assert [d["trip"] for d in deps] == ["t2", "t1"]
    d = deps[0]
    assert (d["line"], d["letter"], d["dest"], d["color"]) == ("Blue", "B", "Downtown Largo", "#009CDE")
    assert d["expected"] - b["now"] == 60 and d["live"] is False
    assert b["name"] == "Stadium-Armory" and b["codes"] == ["D08"]
    assert B.board(net, "PF_D08_C", now=NOW) is None and B.board(net, "STN_X", now=NOW) is None


def test_live_times_a_late_train_and_a_cancelled_one(net):
    _trip(net, "late", "ORANGE", "Vienna", [("PF_D08_C", "07:58:00"), ("PF_D07_C", "08:00:00")])
    _trip(net, "off", "BLUE", "Downtown Largo", [("PF_D08_C", "08:05:00"), ("PF_D07_C", "08:07:00")])
    _trip(net, "ok", "BLUE", "Franconia", [("PF_D08_C", "08:06:00"), ("PF_D07_C", "08:08:00")])
    b = B.board(net, "STN_D08", now=NOW, realtime=FreeLive(late={"late"}, cancelled={"off"}),
                agencies={"wmata": {"has_realtime": True}})
    deps = {d["trip"]: d for d in b["platforms"][0]["departures"]}
    # Scheduled two minutes ago, but running three minutes late: still to come.
    assert deps["late"]["live"] and deps["late"]["expected"] - b["now"] == 60
    assert deps["off"]["cancelled"] and deps["ok"]["live"] is False
    assert b["live_available"] is True
    assert B.summary(b)[0] == {"line": "Orange", "to": "Vienna", "minutes": 1, "time": "live"}


def test_boards_split_by_platform_and_say_when_the_next_train_is_much_later(net):
    _trip(net, "g1", "GREEN", "Greenbelt", [("PF_F03_1", "08:03:00")] + [("PF_D08_C", "08:20:00")])
    _trip(net, "b1", "BLUE", "Downtown Largo", [("PF_D03_C", "10:40:00"), ("PF_D08_C", "10:50:00")])
    b = B.board(net, "STN_D03_F03", now=NOW)
    by = {p["id"]: p for p in b["platforms"]}
    assert by["PF_F03_1"]["label"] == "Green/Yellow Line Track 1"
    assert [d["trip"] for d in by["PF_F03_1"]["departures"]] == ["g1"]
    assert by["PF_D03_C"]["later"] is True and by["PF_D03_C"]["departures"][0]["trip"] == "b1"


def test_board_endpoint(isolated_settings, monkeypatch):
    from fastapi.testclient import TestClient

    from transit_mcp.chat import app as app_mod
    from transit_mcp.chat import trip_api
    from transit_mcp.db.database import init_db

    settings = isolated_settings.model_copy(update={"anthropic_api_key": "test-key"})
    monkeypatch.setattr(app_mod, "get_settings", lambda: settings)

    async def no_start(self):
        self._tools = []

    async def no_stop(self):
        pass

    monkeypatch.setattr(app_mod.McpBridge, "start", no_start)
    monkeypatch.setattr(app_mod.McpBridge, "stop", no_stop)
    init_db(settings.db_path)
    calls = []
    monkeypatch.setattr(trip_api.boards, "board",
                        lambda db, sid, **kw: calls.append(sid) or (
                            {"id": sid, "platforms": []} if sid == "STN_D08" else None))
    with TestClient(app_mod.app) as c:
        assert c.get("/api/board?station=STN_D08").json()["id"] == "STN_D08"
        assert c.get("/api/board?station=STN_D08").status_code == 200
        assert calls == ["STN_D08"]                       # the second one came from the cache
        assert c.get("/api/board?station=STN_NOPE").status_code == 404
        assert c.get("/api/board?station=PF_D08_C").status_code == 404
