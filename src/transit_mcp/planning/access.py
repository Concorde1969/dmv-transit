"""Other ways to start or finish a transit trip, for riders who ask for them, and trips
by bike alone.

* **Bike and park**: ride your own bike to a stop with bike parking near it
  (OpenStreetMap, ``osm.py``), lock it there, ride transit, walk at the other end.
* **Bike on board**: ride your bike to a stop, bring it on every ride (each agency's
  bike rule: ``[bikes]`` in its definition file from its own rider page, else the
  feed's GTFS ``bikes_allowed`` for that trip), ride it from the last stop.
* **Capital Bikeshare**: walk to a station with a bike now, ride to a station with an
  empty dock near the stop, walk to the stop (and the same in reverse at the end).
* **Drive to park & ride**: drive to a lot (Metro's lots from WMATA, the lots in
  ``parking.toml``, and OpenStreetMap's park & ride lots), walk to the stop.

Bike riding is capped at ``TRIP_BIKE_MAX_MIN`` (15 minutes), alone or with transit;
driving to a lot at ``TRIP_DRIVE_MAX_MIN`` (20). Times here are straight-line guesses
(the distance stretched for streets, at a gentle pace); the page swaps in routed times
for the option a rider looks at, as it does for walks.
"""

from __future__ import annotations

import math
from collections import defaultdict
from datetime import date, datetime

from transit_mcp.ingest.gtfs.clusters import haversine_m
from transit_mcp.osm import places_near
from transit_mcp.planning.live import DAY, LivePlanner, NearStop, Point, Ride, _stop_pt

MODES = ("bike", "bikeshare", "drive")

BIKE_DETOUR = 1.3          # riding distance vs straight line
DRIVE_DETOUR = 1.35
PARK_BIKE_M = 150          # bike parking this close to a stop counts as at the stop
LOCK_S = 60                # locking or unlocking a bike, docking a bikeshare bike
PARK_CAR_S = 180           # parking the car and walking out of the lot
LOT_WALK_M = 500           # farthest walk from a park & ride lot to its stop
DOCK_WALK_M = 400          # farthest walk to or from a bikeshare station at the ends
DOCK_STOP_M = 250          # bikeshare station this close to a stop serves it
MAX_ACCESS_STOPS = 20      # per agency, per end


def _pt(name: str | None, lat: float, lon: float, **extra) -> dict:
    return {"name": name, "lat": lat, "lon": lon, **extra}


class BikeRules:
    """Whether a full-size bike may ride along on a ride, and how (``ride_ok``)."""

    def __init__(self, db, agencies: dict[str, dict], tz, day: date | None = None):
        self.db = db
        self.agencies = agencies
        self.tz = tz
        self.day = day            # the service day searched (weekday rules)
        self._trip: dict[tuple[str, str], int | None] = {}
        self._gtfs_yes: set[str] | None = None

    def rule(self, feed: str) -> dict:
        return self.agencies.get(feed, {}).get("bikes") or {}

    def feeds(self) -> set[str]:
        """Agencies some of whose trips take bikes."""
        if self._gtfs_yes is None:
            try:
                self._gtfs_yes = {r[0] for r in self.db.conn.execute(
                    "SELECT DISTINCT feed_id FROM gtfs_trips WHERE bikes_allowed = 1")}
            except Exception:  # noqa: BLE001 - a database from before the column
                self._gtfs_yes = set()
        out = {s for s, a in self.agencies.items() if (a.get("bikes") or {}).get("allowed")}
        return out | {f for f in self._gtfs_yes
                      if (self.rule(f).get("allowed") is not False)}

    def _gtfs(self, feed: str, trip_id: str) -> int | None:
        key = (feed, trip_id)
        if key not in self._trip:
            try:
                row = self.db.conn.execute(
                    "SELECT bikes_allowed FROM gtfs_trips WHERE feed_id = ? AND trip_id = ?",
                    key).fetchone()
            except Exception:  # noqa: BLE001
                row = None
            self._trip[key] = int(row[0]) if row and row[0] not in (None, "") else None
        return self._trip[key]

    def __call__(self, ride: Ride) -> bool:
        rule = self.rule(ride.feed)
        if rule.get("allowed") is False:
            return False
        if rule.get("allowed") is None and self._gtfs(ride.feed, ride.trip_id) != 1:
            return False
        return not self._blocked(rule, ride.dep)

    def _blocked(self, rule: dict, dep_s: int) -> bool:
        if not rule.get("not_during"):
            return False
        day = self.day or datetime.now(self.tz).date()
        # A ride after midnight on yesterday's timetable (dep_s < 0) runs today.
        weekday = day.weekday() < 5
        t = dep_s % DAY
        for w in rule["not_during"]:
            if (w["days"] == "weekdays" and not weekday) or (w["days"] == "weekends" and weekday):
                continue
            h1, m1 = map(int, w["start"].split(":"))
            h2, m2 = map(int, w["end"].split(":"))
            if h1 * 3600 + m1 * 60 <= t < h2 * 3600 + m2 * 60:
                return True
        return False

    def describe(self, feed: str) -> dict:
        """What the page shows on a ride leg: how the bike rides, the agency's rules."""
        rule = self.rule(feed)
        return {"how": rule.get("how"), "rules": rule.get("rules") or None,
                "source": rule.get("source")}


class Access:
    """Start and end stops reached by bike, bikeshare or car, for one search."""

    def __init__(self, planner: LivePlanner, settings, *, bikeshare=None, lots=None,
                 rules: BikeRules | None = None):
        self.p = planner
        self.db = planner.db
        self.s = settings
        self.bikeshare = bikeshare
        self.lots = lots or []          # parking.all_lots(): Metro's and curated lots
        self.rules = rules
        self.bike_max_s = settings.trip_bike_max_min * 60
        self.bike_speed = settings.trip_bike_m_per_min
        self.drive_max_s = settings.trip_drive_max_min * 60
        self.drive_speed = settings.trip_drive_m_per_min

    # -- times ---------------------------------------------------------------------------
    def bike_s(self, meters: float) -> int:
        return int(math.ceil(meters * BIKE_DETOUR / self.bike_speed * 60))

    def drive_s(self, meters: float) -> int:
        return int(math.ceil(meters * DRIVE_DETOUR / self.drive_speed * 60))

    def walk_s(self, meters: float) -> int:
        return self.p.walk_s(meters)

    @property
    def bike_reach_m(self) -> float:
        return self.bike_max_s / 60 * self.bike_speed / BIKE_DETOUR

    # -- helpers -------------------------------------------------------------------------
    def _stops(self, p: Point, radius: float) -> list[tuple[dict, float]]:
        return list(self.p._stops_within(p.lat, p.lon, radius))

    @staticmethod
    def _thin(found: list[NearStop]) -> list[NearStop]:
        """Per agency, the quickest stops to reach: the nearest few, then a spread of the
        rest (a bike reaches farther stops a walk can't: the point of riding there)."""
        by: dict[str, list[NearStop]] = defaultdict(list)
        for s in sorted(found, key=lambda s: s.walk_s):
            by[s.feed].append(s)
        out = []
        for stops in by.values():
            if len(stops) <= MAX_ACCESS_STOPS:
                out += stops
                continue
            near, rest = stops[:8], stops[8:]
            step = len(rest) / (MAX_ACCESS_STOPS - 8)
            out += near + [rest[int(i * step)] for i in range(MAX_ACCESS_STOPS - 8)]
        return out

    # -- own bike, parked at the stop -----------------------------------------------------
    def bike_park(self, origin: Point) -> list[NearStop]:
        reach = self.bike_reach_m
        racks = places_near(self.db, "bike_parking", origin.lat, origin.lon,
                            reach + PARK_BIKE_M)
        if not racks:
            return []
        grid = _Grid(PARK_BIKE_M)
        for r in racks:
            grid.add(r["lat"], r["lon"], r)
        out = []
        for row, d in self._stops(origin, reach + PARK_BIKE_M):
            rack, gap = grid.nearest(row["lat"], row["lon"], PARK_BIKE_M)
            if rack is None:
                continue
            ride = self.bike_s(rack["distance_m"])
            if ride > self.bike_max_s or self.walk_s(d) <= ride:
                continue          # out of reach, or as quick to walk
            walk = self.walk_s(gap) if gap > 20 else 0
            stop = _stop_pt(self.p.stop(row["feed_id"], row["stop_id"]))
            park = _pt(rack["name"] or "Bike parking", rack["lat"], rack["lon"],
                       capacity=rack["tags"].get("capacity"),
                       covered=rack["tags"].get("covered") == "yes",
                       kind=rack["tags"].get("bicycle_parking"))
            legs = [{"mode": "bike", "duration_s": ride + LOCK_S, "fixed_s": LOCK_S,
                     "from": _pt(origin.label, origin.lat, origin.lon), "to": park,
                     "park": True}]
            if walk:
                legs.append({"mode": "walk", "duration_s": walk, "from": park, "to": stop})
            total = ride + LOCK_S + walk
            out.append(NearStop(row["feed_id"], row["stop_id"], stop["name"], row["lat"],
                                row["lon"], total, legs=legs, extra_s=ride // 2 + walk,
                                access="bike"))
        return self._thin(out)

    # -- own bike, brought on board -------------------------------------------------------
    def bike_board(self, p: Point, end: str) -> list[NearStop]:
        if self.rules is None:
            return []
        feeds = self.rules.feeds()
        out = []
        for row, d in self._stops(p, self.bike_reach_m):
            if row["feed_id"] not in feeds:
                continue
            ride = self.bike_s(d)
            if ride > self.bike_max_s:
                continue
            stop = _stop_pt(self.p.stop(row["feed_id"], row["stop_id"]))
            here = _pt(p.label, p.lat, p.lon)
            leg = ({"mode": "bike", "duration_s": ride, "from": here, "to": stop}
                   if end == "origin" else
                   {"mode": "bike", "duration_s": ride, "from": stop, "to": here})
            out.append(NearStop(row["feed_id"], row["stop_id"], stop["name"], row["lat"],
                                row["lon"], ride, legs=[leg], extra_s=ride // 2,
                                access="bike"))
        return self._thin(out)

    # -- Capital Bikeshare ----------------------------------------------------------------
    def bikeshare_end(self, p: Point, end: str) -> list[NearStop]:
        """Stops reached by bikeshare from ``p`` (end "origin"), or from which the rider
        bikeshares to ``p`` ("destination")."""
        if self.bikeshare is None or not self.bikeshare.available:
            return []
        near = self.bikeshare.stations_near(p.lat, p.lon, DOCK_WALK_M,
                                            need="bike" if end == "origin" else "dock")[:3]
        if not near:
            return []
        reach = self.bike_reach_m + DOCK_STOP_M
        far = self.bikeshare.stations_near(p.lat, p.lon, reach,
                                           need="dock" if end == "origin" else "bike")
        if not far:
            return []
        grid = _Grid(DOCK_STOP_M)
        for st in far:
            grid.add(st["lat"], st["lon"], st)
        here = _pt(p.label, p.lat, p.lon)
        out = []
        for row, d in self._stops(p, reach):
            other, gap = grid.nearest(row["lat"], row["lon"], DOCK_STOP_M)
            if other is None:
                continue
            best = None
            for st in near:
                if st["station_id"] == other["station_id"]:
                    continue
                ride = self.bike_s(haversine_m(st["lat"], st["lon"], other["lat"],
                                               other["lon"]))
                if ride > self.bike_max_s:
                    continue
                total = self.walk_s(st["distance_m"]) + LOCK_S + ride + LOCK_S + self.walk_s(gap)
                if best is None or total < best[0]:
                    best = (total, st, ride)
            if best is None or self.walk_s(d) <= best[0]:
                continue          # none in reach, or as quick to walk
            total, st, ride = best
            stop = _stop_pt(self.p.stop(row["feed_id"], row["stop_id"]))
            a, b = (st, other) if end == "origin" else (other, st)
            dock_a = _pt(a["name"], a["lat"], a["lon"], bikes=a["bikes"], ebikes=a["ebikes"])
            dock_b = _pt(b["name"], b["lat"], b["lon"], docks=b["docks"])
            walk_near, walk_gap = self.walk_s(st["distance_m"]), self.walk_s(gap)
            ride_leg = {"mode": "bikeshare", "duration_s": LOCK_S + ride + LOCK_S,
                        "fixed_s": 2 * LOCK_S, "from": dock_a, "to": dock_b}
            if end == "origin":
                legs = [{"mode": "walk", "duration_s": walk_near, "from": here, "to": dock_a},
                        ride_leg,
                        {"mode": "walk", "duration_s": walk_gap, "from": dock_b, "to": stop}]
            else:
                legs = [{"mode": "walk", "duration_s": walk_gap, "from": stop, "to": dock_a},
                        ride_leg,
                        {"mode": "walk", "duration_s": walk_near, "from": dock_b, "to": here}]
            legs = [leg for leg in legs if leg["mode"] != "walk" or leg["duration_s"] >= 20]
            out.append(NearStop(row["feed_id"], row["stop_id"], stop["name"], row["lat"],
                                row["lon"], total, legs=legs,
                                extra_s=walk_near + walk_gap + ride // 2,
                                access="bikeshare"))
        return self._thin(out)

    # -- drive to park & ride --------------------------------------------------------------
    def park_ride_lots(self, p: Point) -> list[dict]:
        reach = self.drive_max_s / 60 * self.drive_speed / DRIVE_DETOUR
        lots = []
        for lot in self.lots:
            # Park & ride: station lots, not airport lots or downtown pay garages.
            if not lot.get("available", True) or lot.get("kind") in ("airport", "garage"):
                continue
            if lot.get("spaces") is None and lot.get("kind") != "station":
                continue
            if str(lot.get("id", "")).startswith("wmata-") and not lot.get("spaces"):
                continue          # a Metro station with Kiss & Ride (short-term) only
            d = haversine_m(p.lat, p.lon, lot["lat"], lot["lon"])
            if d <= reach:
                lots.append({**lot, "distance_m": d})
        for o in places_near(self.db, "park_ride", p.lat, p.lon, reach):
            if any(haversine_m(o["lat"], o["lon"], k["lat"], k["lon"]) < 300 for k in lots):
                continue          # an operator's own lot: its listing has the cost
            tags = o["tags"]
            fee = tags.get("fee")
            lots.append({"id": f"osm-{o['osm_id']}", "operator": tags.get("operator"),
                         "name": o["name"] or "Park & ride lot", "lat": o["lat"],
                         "lon": o["lon"], "spaces": tags.get("capacity"),
                         "cost": "Free" if fee == "no" else None,
                         "source": f"https://www.openstreetmap.org/{o['osm_id']}",
                         "distance_m": o["distance_m"]})
        return lots

    def drive(self, origin: Point) -> list[NearStop]:
        best: dict[tuple[str, str], NearStop] = {}
        here = _pt(origin.label, origin.lat, origin.lon)
        for lot in self.park_ride_lots(origin):
            drive = self.drive_s(lot["distance_m"])
            if drive > self.drive_max_s:
                continue
            spot = _pt(lot["name"], lot["lat"], lot["lon"], operator=lot.get("operator"),
                       cost=lot.get("cost"), spaces=lot.get("spaces"),
                       source=lot.get("source"))
            for row, d in self.p._stops_within(lot["lat"], lot["lon"], LOT_WALK_M):
                walk = self.walk_s(d)
                total = drive + PARK_CAR_S + walk
                key = (row["feed_id"], row["stop_id"])
                if key in best and best[key].walk_s <= total:
                    continue
                stop = _stop_pt(self.p.stop(*key))
                legs = [{"mode": "drive", "duration_s": drive + PARK_CAR_S,
                         "fixed_s": PARK_CAR_S, "from": here, "to": spot}]
                if d > 20:
                    legs.append({"mode": "walk", "duration_s": walk, "from": spot, "to": stop})
                best[key] = NearStop(row["feed_id"], row["stop_id"], stop["name"],
                                     row["lat"], row["lon"], total, legs=legs,
                                     extra_s=PARK_CAR_S + walk * 2, access="drive")
        return self._thin(list(best.values()))


class _Grid:
    """Points in ~cell-sized squares, for 'the nearest one within r' look-ups."""

    def __init__(self, cell_m: float):
        self.cell = cell_m / 111_320.0
        self.cells: dict[tuple[int, int], list[tuple[float, float, dict]]] = defaultdict(list)

    def _key(self, lat: float, lon: float) -> tuple[int, int]:
        return int(lat // self.cell), int(lon * math.cos(math.radians(lat)) // self.cell)

    def add(self, lat: float, lon: float, item: dict) -> None:
        self.cells[self._key(lat, lon)].append((lat, lon, item))

    def nearest(self, lat: float, lon: float, r: float) -> tuple[dict | None, float]:
        ci, cj = self._key(lat, lon)
        best, best_d = None, r
        for di in (-1, 0, 1):
            for dj in (-1, 0, 1):
                for la, lo, item in self.cells.get((ci + di, cj + dj), ()):
                    d = haversine_m(lat, lon, la, lo)
                    if d <= best_d:
                        best, best_d = item, d
        return best, best_d


# -- whole searches --------------------------------------------------------------------------
GROUP = {"transit": "transit", "walk": "transit", "bike": "bike", "bike_park": "bike",
         "bike_board": "bike", "bikeshare": "bikeshare", "bikeshare_transit": "bikeshare",
         "drive_transit": "drive"}


def plan_modes(planner: LivePlanner, access: Access, origin: Point, destination: Point,
               modes: set[str]) -> list[dict]:
    """Options for the extra ways of travelling the rider turned on, each tagged with
    its ``mode`` (bike_park, bike_board, bikeshare_transit, drive_transit)."""
    out: list[dict] = []
    walk_end = planner.stops_near(destination)
    if "bike" in modes:
        found = planner.plan_access(origin, destination, access.bike_park(origin), walk_end)
        out += _tag(found, "bike_park")
        rules = access.rules
        found = planner.plan_access(origin, destination,
                                    access.bike_board(origin, "origin"),
                                    access.bike_board(destination, "destination"),
                                    ride_ok=rules)
        out += _tag(found, "bike_board")
    if "bikeshare" in modes:
        walk_start = planner.stops_near(origin)
        o_stops = _merge(walk_start, access.bikeshare_end(origin, "origin"))
        d_stops = _merge(walk_end, access.bikeshare_end(destination, "destination"))

        def uses_bikeshare(c) -> bool:
            return any(planner._end_stop(c, e) is not None
                       and planner._end_stop(c, e).access == "bikeshare"
                       for e in ("origin", "destination"))

        found = planner.plan_access(origin, destination, o_stops, d_stops,
                                    keep=uses_bikeshare)
        out += _tag(found, "bikeshare_transit")
    if "drive" in modes:
        found = planner.plan_access(origin, destination, access.drive(origin), walk_end)
        out += _tag(found, "drive_transit")
    return out


def _tag(options: list[dict], mode: str) -> list[dict]:
    return [{**o, "mode": mode, "id": f"{mode}:{o['id']}"} for o in options]


def _merge(walk: list[NearStop], other: list[NearStop]) -> list[NearStop]:
    """Each stop once: the quicker way of reaching it."""
    best = {(s.feed, s.stop_id): s for s in walk}
    for s in other:
        key = (s.feed, s.stop_id)
        if key not in best or s.walk_s < best[key].walk_s:
            best[key] = s
    return list(best.values())


def bike_only(access: Access, origin: Point, destination: Point, now: int,
              modes: set[str]) -> list[dict]:
    """Riding the whole way, when the ride takes TRIP_BIKE_MAX_MIN or less: your own
    bike, and Capital Bikeshare between stations near each end."""
    out = []
    d = haversine_m(origin.lat, origin.lon, destination.lat, destination.lon)
    a = _pt(origin.label, origin.lat, origin.lon)
    b = _pt(destination.label, destination.lat, destination.lon)
    if "bike" in modes:
        ride = access.bike_s(d)
        if ride <= access.bike_max_s:
            out.append(_door_option("bike", [{"mode": "bike", "duration_s": ride,
                                              "from": a, "to": b}], now))
    if "bikeshare" in modes and access.bikeshare is not None and access.bikeshare.available:
        starts = access.bikeshare.stations_near(origin.lat, origin.lon, DOCK_WALK_M,
                                                need="bike")[:3]
        ends = access.bikeshare.stations_near(destination.lat, destination.lon,
                                              DOCK_WALK_M, need="dock")[:3]
        best = None
        for s in starts:
            for e in ends:
                if s["station_id"] == e["station_id"]:
                    continue
                ride = access.bike_s(haversine_m(s["lat"], s["lon"], e["lat"], e["lon"]))
                if ride > access.bike_max_s:
                    continue
                total = (access.walk_s(s["distance_m"]) + ride + 2 * LOCK_S
                         + access.walk_s(e["distance_m"]))
                if best is None or total < best[0]:
                    best = (total, s, e, ride)
        if best:
            _, s, e, ride = best
            dock_a = _pt(s["name"], s["lat"], s["lon"], bikes=s["bikes"], ebikes=s["ebikes"])
            dock_b = _pt(e["name"], e["lat"], e["lon"], docks=e["docks"])
            legs = [{"mode": "walk", "duration_s": access.walk_s(s["distance_m"]),
                     "from": a, "to": dock_a},
                    {"mode": "bikeshare", "duration_s": ride + 2 * LOCK_S,
                     "fixed_s": 2 * LOCK_S, "from": dock_a, "to": dock_b},
                    {"mode": "walk", "duration_s": access.walk_s(e["distance_m"]),
                     "from": dock_b, "to": b}]
            legs = [x for x in legs if x["mode"] != "walk" or x["duration_s"] >= 20]
            out.append(_door_option("bikeshare", legs, now))
    return out


def _door_option(mode: str, legs: list[dict], now: int) -> dict:
    total = sum(x["duration_s"] for x in legs)
    return {"id": mode, "mode": mode, "door_to_door": True,
            "leave_at": now, "depart_at": now, "arrive_at": now + total,
            "duration_s": total, "wait_s": 0,
            "walk_s": sum(x["duration_s"] for x in legs if x["mode"] == "walk"),
            "transfers": 0, "live": False, "fare_estimate": None,
            "access": {"origin": mode, "destination": mode}, "legs": legs}


LATE_S = 30 * 60   # an option arriving this much after the soonest one isn't offered


def prune(against: list[dict], extra: list[dict]) -> list[dict]:
    """The extra options worth showing next to the transit ones (``against``: their
    arrive_at and walk_s): none that a transit option beats on both arrival and
    walking, and none arriving more than LATE_S after the soonest option of all."""
    soonest = min((o["arrive_at"] for o in [*against, *extra]), default=None)
    out = []
    for e in extra:
        if soonest is not None and e["arrive_at"] > soonest + LATE_S:
            continue
        if any(t["arrive_at"] <= e["arrive_at"] and t["walk_s"] <= e["walk_s"]
               for t in against):
            continue
        out.append(e)
    return out


def merge_options(transit: list[dict], extra: list[dict]) -> list[dict]:
    """Every way of travelling near the top: the best of each kind first (transit, bike,
    bikeshare, drive), then the next of each, and so on. Within a kind, soonest arrival
    first (transit keeps its own order: close stops first)."""
    groups: dict[str, list[dict]] = {"transit": list(transit)}
    for o in extra:
        groups.setdefault(GROUP.get(o.get("mode"), o.get("mode")), []).append(o)
    for k, opts in groups.items():
        if k != "transit":
            opts.sort(key=lambda o: o["arrive_at"])
    out, i = [], 0
    while any(i < len(v) for v in groups.values()):
        for k in ("transit", "bike", "bikeshare", "drive"):
            if i < len(groups.get(k, [])):
                out.append(groups[k][i])
        i += 1
    return out
