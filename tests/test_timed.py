"""Trips at a chosen time and trips with stops along the way (planning/timed.py)."""

from __future__ import annotations

from datetime import datetime
from zoneinfo import ZoneInfo

from transit_mcp.planning import timed
from transit_mcp.planning.live import Point

TZ = ZoneInfo("America/New_York")
NOW = datetime(2027, 1, 4, 8, 0, tzinfo=TZ)        # a Monday, 8:00 AM
HOME, SHOP, LUNCH, WORK = (Point(38.90, -77.03, "Home"), Point(38.91, -77.02, "Shop"),
                           Point(38.89, -77.01, "Lunch"), Point(38.88, -77.00, "Work"))
RIDE_S, WALK_S, EVERY_S = 20 * 60, 5 * 60, 15 * 60


class FakePlanner:
    """A bus every 15 minutes on the quarter hour: a 5-minute walk to it, a 20-minute
    ride. Options leave within 3 hours of the start."""

    def __init__(self, start: datetime, live: bool, calls: list):
        self.start, self.live = int(start.timestamp()), live
        calls.append((start, live))

    def plan(self, origin, dest, *, next_trip=True):
        first = -(-(self.start + WALK_S) // EVERY_S) * EVERY_S
        options = []
        for k in range(12):
            board = first + k * EVERY_S
            options.append({"id": f"{origin.label}-{dest.label}-{board}",
                            "leave_at": board - WALK_S, "depart_at": board,
                            "arrive_at": board + RIDE_S, "legs": []})
        return {"options": options[:3], "outcome": "ok", "origin": {}, "destination": {}}


def _make(calls):
    return lambda start, live: FakePlanner(start, live, calls)


def _at(h, m):
    return NOW.replace(hour=h, minute=m)


def _clock(epoch):
    return datetime.fromtimestamp(epoch, TZ).strftime("%H:%M")


def test_leave_now_and_depart_at_plan_forward_live_only_near_now():
    calls = []
    now = timed.leg(_make(calls), HOME, WORK, now=NOW)
    assert now["timing"] == {"mode": "now", "at": int(NOW.timestamp())}
    assert _clock(now["options"][0]["leave_at"]) == "08:10" and calls[-1][1] is True
    later = timed.leg(_make(calls), HOME, WORK, now=NOW, depart_at=_at(14, 0))
    assert later["timing"]["mode"] == "depart"
    assert _clock(later["options"][0]["leave_at"]) == "14:10"
    assert calls[-1] == (_at(14, 0), False)              # the timetable, hours ahead
    past = timed.leg(_make(calls), HOME, WORK, now=NOW, depart_at=_at(7, 0))
    assert past["timing"]["mode"] == "now"               # a past time: leave now


def test_arrive_by_keeps_trips_in_time_latest_with_spare_first():
    calls = []
    r = timed.leg(_make(calls), HOME, WORK, now=NOW, arrive_by=_at(12, 0))
    arrive = [_clock(o["arrive_at"]) for o in r["options"]]
    # 11:35 arrives with 25 min to spare, 11:50 with 10; both fit, latest-leaving first.
    assert arrive[0] == "11:50" and all(a <= "12:00" for a in arrive)
    assert r["timing"] == {"mode": "arrive", "at": int(_at(12, 0).timestamp())}
    assert r["outcome"] == "ok" and r.get("notice") is None


def test_arrive_by_a_passed_time_or_too_soon():
    calls = []
    past = timed.leg(_make(calls), HOME, WORK, now=NOW, arrive_by=_at(7, 30))
    assert past["outcome"] == "past" and not past["options"] and "passed" in past["notice"]
    soon = timed.leg(_make(calls), HOME, WORK, now=NOW, arrive_by=_at(8, 20))
    assert soon["outcome"] == "late" and "earliest trip arrives at 8:35" in soon["notice"]


def test_walk_only_arrives_a_few_minutes_early():
    def finish(result, o, d, start):
        result["options"].insert(0, {"id": "walk", "walk_only": True, "leave_at": start,
                                     "depart_at": start, "arrive_at": start + 600})
    r = timed.leg(_make([]), HOME, SHOP, now=NOW, arrive_by=_at(10, 0), finish=finish)
    walk = next(o for o in r["options"] if o.get("walk_only"))
    assert _clock(walk["arrive_at"]) == "09:55" and _clock(walk["leave_at"]) == "09:45"


def test_a_chain_leaves_each_stop_after_the_time_spent_there():
    r = timed.chain(_make([]), [HOME, SHOP, LUNCH, WORK], [20, 60], now=NOW)
    legs = r["legs"]
    assert [x["index"] for x in legs] == [0, 1, 2] and r["complete"]
    first, second, third = (x["plan"]["options"][x["chosen"]] for x in legs)
    assert _clock(first["arrive_at"]) == "08:35"
    # Ready at 8:55 after 20 minutes at the shop: the 9:00 bus means leaving at 8:55.
    assert legs[0]["ready_at"] == first["arrive_at"] + 20 * 60
    assert _clock(second["leave_at"]) == "08:55" and legs[0]["spare_s"] == 0
    # An hour at lunch from 9:20: ready 10:20; the 10:30 bus, leaving at 10:25.
    assert _clock(third["leave_at"]) == "10:25" and legs[1]["spare_s"] == 5 * 60
    assert legs[2]["stay_min"] is None and "ready_at" not in legs[2]
    assert _clock(r["leave_at"]) == "08:10" and _clock(r["arrive_at"]) == "10:50"
    assert r["stops"] == 2


def test_a_chain_arriving_by_a_time_is_worked_backward():
    r = timed.chain(_make([]), [HOME, SHOP, WORK], [30], now=NOW, arrive_by=_at(12, 0))
    first, second = (x["plan"]["options"][x["chosen"]] for x in r["legs"])
    assert _clock(second["arrive_at"]) == "11:50"
    # It leaves the shop at 11:25; 30 minutes there means arriving by 10:55.
    assert first["arrive_at"] + 30 * 60 <= second["leave_at"]
    assert _clock(first["arrive_at"]) <= "10:55"
    assert r["timing"]["mode"] == "arrive" and r["complete"]
    assert [x["index"] for x in r["legs"]] == [0, 1]


def test_later_legs_planned_again_from_a_new_start():
    start = _at(9, 40)
    r = timed.chain(_make([]), [HOME, SHOP, LUNCH, WORK], [20, 60], now=NOW,
                    from_leg=1, start_at=start)
    assert [x["index"] for x in r["legs"]] == [1, 2] and r["from_leg"] == 1
    assert _clock(r["legs"][0]["plan"]["options"][0]["leave_at"]) == "09:40"


def test_a_leg_with_no_trips_stops_the_chain_and_says_where():
    class Nothing(FakePlanner):
        def plan(self, origin, dest, *, next_trip=True):
            if dest.label == "Lunch":
                return {"options": [], "outcome": "no_trips",
                        "notice": "No trips in the next 3 hours from stops near you."}
            return super().plan(origin, dest)
    r = timed.chain(lambda s, live: Nothing(s, live, []), [HOME, SHOP, LUNCH, WORK],
                    [20, 60], now=NOW)
    assert not r["complete"] and len(r["legs"]) == 2 and r["legs"][1]["chosen"] is None
    assert r["notice"].startswith("From Shop to Lunch: No trips")
    assert "leave_at" not in r


def test_stay_minutes_are_whole_and_bounded():
    assert timed.stays([20, "45", None, -5, 10_000, "x"], 6) == [20, 45, 30, 0, 720, 30]
    assert timed.stays([], 2) == [30, 30]
