"""Departure boards for Metrorail stations: the trains leaving each platform soon.

Times come from WMATA's GTFS timetable (found through Transitland, loaded locally),
through the same service-day rules as the trip planner (planning/live.py), with each
train's live time from WMATA's GTFS-realtime feed where it has one (planning/realtime.py;
only the free direct feed is asked, never a paid Transitland call). A train that ends at
this station isn't a departure and is left out.

A station is its GTFS parent stop (``STN_D08``; ``STN_D03_F03`` where two lines' stations
are one), and its platforms are the stops under it (``PF_D08_C``). :func:`find_station`
turns what a rider types ("stadium armory", "Gallery Pl-Chinatown", "DCA") into one.
"""

from __future__ import annotations

import difflib
import re
from collections import defaultdict
from datetime import datetime

from transit_mcp.db.database import Database
from transit_mcp.planning.live import LivePlanner, LiveSettings

FEED = "wmata"
WINDOW_S = 75 * 60            # trains leaving in the next this long
LATE_LOOK_S = 20 * 60         # scheduled this long ago, but maybe running late
LATER_S = 8 * 3600            # nothing soon on a platform (late at night): its next train
PER_PLATFORM = 8

# Words riders use that the station names spell differently, or leave out.
_ABBR = {"pl": "place", "sq": "square", "av": "avenue", "ave": "avenue", "rd": "road",
         "st": "street", "mt": "mount", "u": "university", "ft": "fort", "natl": "national"}
_DROP = {"station", "stations", "metro", "metrorail", "stop", "the", "at", "platform"}
ALIASES = {"dca": "C10", "reagan": "C10", "national airport": "C10", "iad": "N10",
           "dulles": "N10", "chinatown": "B01", "largo": "G05"}


def _norm(text: str) -> str:
    words = re.sub(r"[^a-z0-9]+", " ", (text or "").lower().replace("&", " and ")
                   .replace("'", "")).split()
    return " ".join(_ABBR.get(w, w) for w in words if w not in _DROP)


def stations(db: Database) -> list[dict]:
    """Every Metrorail station: {"id", "name", "codes", "lat", "lon", "names"}."""
    rows = db.conn.execute(
        "SELECT stop_id, name, lat, lon FROM gtfs_stops WHERE feed_id = ? AND "
        "location_type = 1 AND stop_id LIKE 'STN\\_%' ESCAPE '\\'", (FEED,)).fetchall()
    out, by_code = [], {}
    for r in rows:
        codes = r["stop_id"].split("_")[1:]
        s = {"id": r["stop_id"], "name": r["name"] or r["stop_id"], "codes": codes,
             "lat": r["lat"], "lon": r["lon"], "names": {_norm(r["name"] or "")}}
        out.append(s)
        by_code.update({c: s for c in codes})
    # WMATA's own names for them too (the stations table): "Gallery Pl-Chinatown".
    try:
        for r in db.conn.execute("SELECT code, name FROM stations"):
            if r["code"] in by_code:
                by_code[r["code"]]["names"].add(_norm(r["name"]))
    except Exception:  # noqa: BLE001 - not loaded (tests): the GTFS names are enough
        pass
    for alias, code in ALIASES.items():
        if code in by_code:
            by_code[code]["names"].add(alias)
    return out


def find_station(db: Database, query: str) -> list[dict]:
    """The stations a rider means, best first: one when it's clear, a few when the name
    fits several ("Farragut"), none when nothing is close."""
    q = _norm(query)
    if not q:
        return []
    every = stations(db)
    exact = [s for s in every if q in s["names"]]
    if exact:
        return exact
    words = set(q.split())
    within = [s for s in every if any(words <= set(n.split()) for n in s["names"])]
    if within:
        return sorted(within, key=lambda s: min(len(n) for n in s["names"]))
    scored = sorted(((max(difflib.SequenceMatcher(None, q, n).ratio() for n in s["names"]), s)
                     for s in every), key=lambda x: -x[0])
    best = [s for score, s in scored if score >= 0.75]
    return best[:3]


def _platform_label(station: str, name: str) -> str:
    """"L'Enfant Plaza, Green/Yellow Line Track 1 Platform" -> "Green/Yellow Line Track 1"."""
    label = name.split(", ", 1)[1] if name.startswith(station + ", ") else name
    label = re.split(r" Platform\b", label)[0]
    return re.sub(r" Center$", "", label).strip()


def board(db: Database, station_id: str, *, realtime=None, agencies: dict | None = None,
          tz: str = "America/New_York", now: datetime | None = None) -> dict | None:
    """The station's next departures, per platform. Times are epoch seconds."""
    st = db.conn.execute("SELECT stop_id, name, lat, lon FROM gtfs_stops WHERE feed_id = ? "
                         "AND stop_id = ? AND location_type = 1", (FEED, station_id)).fetchone()
    if st is None:
        return None
    plats = db.conn.execute(
        "SELECT stop_id, name FROM gtfs_stops WHERE feed_id = ? AND parent_station = ? AND "
        "(location_type IS NULL OR location_type IN (0, '')) ORDER BY stop_id",
        (FEED, station_id)).fetchall()
    planner = LivePlanner(db, cfg=LiveSettings(), tz=tz, now=now)
    now_s = planner.now_s
    live_ok = bool(realtime) and (agencies or {}).get(FEED, {}).get("has_realtime", True)
    routes = {r["route_id"]: r for r in db.conn.execute(
        "SELECT route_id, short_name, long_name, color, text_color FROM gtfs_routes "
        "WHERE feed_id = ?", (FEED,))}

    def calls(stop_ids, lo, hi):
        found = planner.calls_at(FEED, stop_ids, (lo, hi))
        trips = sorted({c.trip_id for c in found})
        last = {}
        for i in range(0, len(trips), 500):
            chunk = trips[i:i + 500]
            last.update(db.conn.execute(
                f"SELECT trip_id, MAX(stop_sequence) FROM gtfs_stop_times WHERE feed_id = ? "
                f"AND trip_id IN ({','.join('?' * len(chunk))}) GROUP BY trip_id",
                (FEED, *chunk)).fetchall())
        return [c for c in found if c.seq < last.get(c.trip_id, c.seq + 1)]

    def row(c) -> dict:
        exp, is_live, cancelled = c.dep, False, False
        if live_ok and realtime.free(FEED, c.stop_id):
            hit, _ = realtime.lookup(FEED, c.stop_id, c.trip_id, c.seq, c.dep, planner.today)
            if hit:
                is_live, cancelled = bool(hit.get("live")), bool(hit.get("cancelled"))
                if hit.get("dep_s") is not None:
                    exp = hit["dep_s"]
                elif hit.get("delay") is not None:
                    exp = c.dep + int(hit["delay"])
        r = routes.get(c.route_id)
        return {"trip": c.trip_id, "platform": c.stop_id,
                "line": (r["long_name"] or r["short_name"] or c.route_id) if r else c.route_id,
                "letter": (r["short_name"] or "") if r else "",
                "color": f"#{r['color']}" if r and r["color"] else "#5B6770",
                "text": f"#{r['text_color']}" if r and r["text_color"] else "#FFFFFF",
                "dest": c.headsign or "", "sched": planner._epoch(c.dep),
                "expected": planner._epoch(exp), "live": is_live, "cancelled": cancelled,
                "_exp_s": exp}

    by_plat: dict[str, list[dict]] = defaultdict(list)
    for c in calls([p["stop_id"] for p in plats], now_s - LATE_LOOK_S, now_s + WINDOW_S):
        r = row(c)
        if now_s - 30 <= r["_exp_s"] <= now_s + WINDOW_S:
            by_plat[c.stop_id].append(r)
    out = []
    for p in plats:
        deps = sorted(by_plat.get(p["stop_id"], []), key=lambda r: (r["_exp_s"], r["dest"]))
        later = False
        if not deps:   # nothing soon (late at night): the platform's next trains
            deps = sorted((row(c) for c in calls([p["stop_id"]], now_s + WINDOW_S,
                                                 now_s + LATER_S)),
                          key=lambda r: r["_exp_s"])[:2]
            later = bool(deps)
        seen, keep = set(), []
        for r in deps:     # the same train listed twice (two timetables): once
            key = (r["dest"], r["line"], r["expected"] // 60)
            if key not in seen:
                seen.add(key)
                keep.append({k: v for k, v in r.items() if not k.startswith("_")})
        out.append({"id": p["stop_id"], "label": _platform_label(st["name"], p["name"] or ""),
                    "later": later, "departures": keep[:PER_PLATFORM]})
    lines = sorted({d["line"] for p in out for d in p["departures"]})
    return {"id": st["stop_id"], "name": st["name"], "lat": st["lat"], "lon": st["lon"],
            "codes": st["stop_id"].split("_")[1:], "now": planner._epoch(now_s),
            "platforms": out, "lines": lines,
            "live_available": bool(live_ok and realtime.available()),
            "source": "WMATA's GTFS timetable and live train feed, via Transitland"}


def summary(b: dict, most: int = 6) -> list[dict]:
    """The board's next trains in time order, for the assistant: minutes from now."""
    deps = sorted((d for p in b["platforms"] for d in p["departures"]),
                  key=lambda d: d["expected"])[:most]
    return [{"line": d["line"], "to": d["dest"],
             "minutes": max(0, round((d["expected"] - b["now"]) / 60)),
             "time": "live" if d["live"] else "scheduled",
             **({"cancelled": True} if d["cancelled"] else {})} for d in deps]
