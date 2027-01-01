"""Trips at a chosen time, and trips with stops along the way.

Depart at: the planner looks forward from that time. Arrive by: it plans from earlier
starts and keeps the trips that get there in time, the latest-leaving first (with a few
minutes to spare when a trip allows). Live times only apply near the present; later
trips are the timetable.

A trip with stops is a chain of legs. Each leg leaves once the rider is ready to go on:
they arrived at the stop and spent the time they said they would there. Planned to arrive
by a time, the chain is worked backward from the last leg, so every stop keeps its time.
A leg can be planned again from a new start (the rider picked a later bus for the leg
before, or is running late), and the legs after it follow.

Used by the site's trip planner (chat/trip_api.py), the assistant, and the MCP server's
plan_trip tool; each passes ``make(start, live)`` to build a planner starting at ``start``
and ``finish(result, origin, dest, start_epoch)`` for its own extras (the walk option,
rider reports).
"""

from __future__ import annotations

from collections.abc import Callable
from datetime import datetime, timedelta

from transit_mcp.planning.describe import clock
from transit_mcp.planning.live import Point

MAX_STOPS = 3                  # stops between the start and the destination
MAX_STAY_MIN = 12 * 60
LIVE_AHEAD_S = 30 * 60         # live times are asked for trips starting this soon
LOOK_BACK_MIN = (45, 90, 150, 240)   # how far before an arrive-by time to start searching
SPARE_S = 5 * 60               # arrive-by: aim to get there this early, when a trip allows
ARRIVE_KEEP = 4                # arrive-by options offered

Make = Callable[[datetime, bool], object]
Finish = Callable[[dict, Point, Point, int], None] | None


def _pt(p: Point) -> dict:
    return {"lat": p.lat, "lon": p.lon, "label": p.label}


def _live(start: datetime, now: datetime) -> bool:
    return (start - now).total_seconds() < LIVE_AHEAD_S


def leg(make: Make, origin: Point, dest: Point, *, now: datetime,
        depart_at: datetime | None = None, arrive_by: datetime | None = None,
        finish: Finish = None) -> dict:
    """Options from ``origin`` to ``dest``: leaving now, at ``depart_at``, or arriving by
    ``arrive_by``. The result is the planner's (``options`` and the rest) plus
    ``timing``: ``{"mode": "now" | "depart" | "arrive", "at": epoch}``."""
    if arrive_by is not None:
        return _arrive_by(make, origin, dest, arrive_by, now, finish)
    later = depart_at is not None and depart_at > now + timedelta(minutes=1)
    start = depart_at if later else now
    result = make(start, _live(start, now)).plan(origin, dest)
    if finish:
        finish(result, origin, dest, int(start.timestamp()))
    result["timing"] = {"mode": "depart" if later else "now", "at": int(start.timestamp())}
    return result


def _arrive_by(make: Make, origin: Point, dest: Point, target: datetime, now: datetime,
               finish: Finish) -> dict:
    tz = target.tzinfo
    target_s = int(target.timestamp())
    timing = {"mode": "arrive", "at": target_s}
    if target <= now + timedelta(minutes=1):
        return {"origin": _pt(origin), "destination": _pt(dest), "options": [],
                "outcome": "past", "timing": timing, "now": int(now.timestamp()),
                "notice": f"{clock(target_s, tz)} has already passed. Pick a later time."}
    result = None
    for back in LOOK_BACK_MIN:
        start = max(target - timedelta(minutes=back), now)
        result = make(start, _live(start, now)).plan(origin, dest, next_trip=False)
        if finish:
            finish(result, origin, dest, int(start.timestamp()))
        _walk_to_arrive(result, target_s)
        fits = [o for o in result.get("options") or [] if o["arrive_at"] <= target_s]
        if fits:
            # With a few minutes to spare first, then the latest to leave.
            fits.sort(key=lambda o: (target_s - o["arrive_at"] < SPARE_S, -o["leave_at"]))
            result.update(options=fits[:ARRIVE_KEEP], outcome="ok", notice=None,
                          timing=timing)
            result.pop("next_trip", None)
            return result
        if start <= now:
            break
    options = sorted(result.get("options") or [], key=lambda o: o["arrive_at"])[:3]
    result.update(options=options, timing=timing, outcome="late" if options else "no_trips")
    result.pop("next_trip", None)
    if options:
        result["notice"] = (f"Nothing in the timetable gets there by {clock(target_s, tz)}. "
                            f"The earliest trip arrives at {clock(options[0]['arrive_at'], tz)}.")
    return result


def _walk_to_arrive(result: dict, target_s: int) -> None:
    """A "just walk" option leaves in time to arrive a few minutes early."""
    for o in result.get("options") or []:
        if o.get("walk_only"):
            shift = target_s - SPARE_S - o["arrive_at"]
            o["leave_at"] += shift
            o["depart_at"] += shift
            o["arrive_at"] += shift


# ------------------------------------------------------------------ trips with stops
def chain(make: Make, points: list[Point], stays_min: list[int], *, now: datetime,
          depart_at: datetime | None = None, arrive_by: datetime | None = None,
          finish: Finish = None, from_leg: int = 0, start_at: datetime | None = None,
          progress: Callable[[dict], None] | None = None) -> dict:
    """The trip through ``points`` (start, stops, destination), spending ``stays_min[i]``
    minutes at stop ``i`` (``points[i + 1]``).

    Leaving now or at ``depart_at``, each leg is planned forward from when the rider is
    ready to leave its start; arriving by ``arrive_by``, backward from the destination.
    With ``start_at``, only the legs from ``from_leg`` are planned, forward from that
    time (the page keeps the legs before it). Each leg's ``chosen`` option is its first,
    and the times of the legs after it follow from that one. ``progress`` is called with
    each leg as soon as it is planned (the page shows them as they come)."""
    n = len(points) - 1
    if n < 1:
        raise ValueError("a trip needs a start and a destination")
    if len(stays_min) != n - 1:
        raise ValueError("one time to spend for each stop")
    tz = now.tzinfo
    legs: list[dict | None] = [None] * n

    def record(i: int, result: dict) -> dict | None:
        options = result.get("options") or []
        legs[i] = {"index": i, "from": _pt(points[i]), "to": _pt(points[i + 1]),
                   "stay_min": stays_min[i] if i < n - 1 else None,
                   "plan": result, "chosen": 0 if options else None}
        if progress:
            progress(legs[i])
        return options[0] if options else None

    backward = arrive_by is not None and start_at is None
    if backward:
        t = arrive_by
        for i in reversed(range(n)):
            opt = record(i, leg(make, points[i], points[i + 1], now=now, arrive_by=t,
                                finish=finish))
            if opt is None:
                break
            if i:
                t = datetime.fromtimestamp(opt["leave_at"] - stays_min[i - 1] * 60, tz)
        timing = {"mode": "arrive", "at": int(arrive_by.timestamp())}
    else:
        t = start_at or depart_at or now
        for i in range(from_leg, n):
            opt = record(i, leg(make, points[i], points[i + 1], now=now, depart_at=t,
                                finish=finish))
            if opt is None:
                break
            if i < n - 1:
                t = datetime.fromtimestamp(opt["arrive_at"] + stays_min[i] * 60, tz)
        first = legs[from_leg]["plan"]["timing"] if legs[from_leg] else None
        timing = ({"mode": "depart", "at": int(depart_at.timestamp())}
                  if depart_at and (first or {}).get("mode") == "depart" and not start_at
                  else first or {"mode": "now", "at": int(now.timestamp())})

    _spare(legs)
    done = [x for x in legs if x is not None]
    complete = all(x is not None and x["chosen"] is not None for x in legs[from_leg:])
    out = {"legs": done, "from_leg": from_leg, "timing": timing, "complete": complete,
           "stops": len(points) - 2, "now": int(now.timestamp())}
    chosen = [x["plan"]["options"][x["chosen"]] for x in done if x["chosen"] is not None]
    if complete and chosen:
        out["leave_at"], out["arrive_at"] = chosen[0]["leave_at"], chosen[-1]["arrive_at"]
    stuck = next((x for x in legs[from_leg:] if x is not None and x["chosen"] is None), None)
    if stuck:
        why = stuck["plan"].get("notice") or "No trips were found."
        out["notice"] = f"From {stuck['from']['label']} to {stuck['to']['label']}: {why}"
    if backward and complete and chosen:
        target = int(arrive_by.timestamp())
        if chosen[-1]["arrive_at"] > target:
            out["notice"] = (f"This is the earliest way through your stops; it reaches "
                             f"{points[-1].label} at {clock(chosen[-1]['arrive_at'], tz)}, "
                             f"after {clock(target, tz)}.")
    return out


def _spare(legs: list[dict | None]) -> None:
    """At each stop: when the rider is ready to go on, and the time left over before the
    next leg leaves (waiting for the bus, spent at the stop instead)."""
    for a, b in zip(legs, legs[1:]):
        if a is None or a["chosen"] is None:
            continue
        arrive = a["plan"]["options"][a["chosen"]]["arrive_at"]
        a["ready_at"] = arrive + (a["stay_min"] or 0) * 60
        if b is not None and b["chosen"] is not None:
            leave = b["plan"]["options"][b["chosen"]]["leave_at"]
            a["spare_s"] = max(0, leave - a["ready_at"])


def stays(values: list, count: int) -> list[int]:
    """Whole minutes at each stop, 0 to 12 hours (a missing value: 30 minutes)."""
    out = []
    for i in range(count):
        v = values[i] if i < len(values) else None
        try:
            m = int(v) if v is not None else 30
        except (TypeError, ValueError):
            m = 30
        out.append(max(0, min(MAX_STAY_MIN, m)))
    return out
