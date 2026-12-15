"""Which Metro car to ride in: the one that stops by the escalator, stairs or elevator
the rider needs, from the platform diagrams in ``platform_layouts`` /
``platform_egresses`` (ingest/sources/station_exits.py; u/eable2's DCMetroStationExits,
not a WMATA product).

A diagram draws the platform left to right, x from 0.5 to 72.5. Trains on its "wb"
track (the top one, ``wb_dir``) run toward the left, so their 1st car stops at the
left end; "eb" trains run the other way. At the end of a line every arriving train
runs one way ("Terminus WB" / "Terminus EB"). ``platform_doors`` gives where each car's
doors stop for a wb train; for an eb train the platform is mirrored (x -> 73 - x).
"""

from __future__ import annotations

import json
import math
import re
import sqlite3
import unicodedata

SOURCE = ("Platform diagrams by u/eable2 (github.com/eable2/DCMetroStationExits), "
          "not a WMATA product")
KIND = {"esc": "escalator", "stair": "stairs", "el": "elevator", "exit": "walkway"}
LINE_NAMES = {"RD": "Red", "OR": "Orange", "SV": "Silver", "BL": "Blue", "YL": "Yellow",
              "GR": "Green"}
COMPASS = {"n": 0, "ne": 45, "e": 90, "se": 135, "s": 180, "sw": 225, "w": 270, "nw": 315}
M_PER_X = 600 * 0.3048 / 72          # a 600 ft platform drawn as 72 units
# Words that say nothing about which exit: street types, quadrants, filler.
STOP_WORDS = {"st", "sts", "ave", "rd", "blvd", "nw", "ne", "sw", "se", "n", "s", "e", "w",
              "and", "the", "of", "to", "at", "entrance", "exit", "exits", "station",
              "elevator", "escalator", "escalators", "side", "street", "only", "platform",
              "trains", "all", "path", "no", "on", "in"}
_TRAINS = re.compile(r"\b((?:RD|GR|YL|BL|OR|SV)(?:/(?:RD|GR|YL|BL|OR|SV))*) Trains"
                     r"(?: to ([^,]+))?")


def ordinal(n: int) -> str:
    return f"{n}{'th' if 10 <= n % 100 <= 20 else {1: 'st', 2: 'nd', 3: 'rd'}.get(n % 10, 'th')}"


def car_words(n: int) -> str:
    """"the front car", "the 3rd car from the front", "the last car"."""
    return {1: "the front car", 8: "the last car"}.get(n, f"the {ordinal(n)} car from the front")


def _line_words(codes: str) -> str:
    """"BL/OR/SV" -> "Blue, Orange and Silver Line"."""
    names = [LINE_NAMES.get(c, c) for c in codes.split("/")]
    return (", ".join(names[:-1]) + " and " + names[-1] if len(names) > 1 else names[0]) + " Line"


def clean_label(label: str | None, purpose: str) -> str | None:
    """A diagram label as a destination. Leaving: just the streets and exits ("RD Trains
    to Shady Grove, Exits A, B" -> "Exits A, B"). Changing lines: the trains ("Red Line
    trains to Shady Grove")."""
    if not label:
        return None
    if purpose == "transfer":
        m = _TRAINS.search(label)
        if not m:
            return None
        return f"{_line_words(m.group(1))} trains" + (f" to {m.group(2).strip()}"
                                                       if m.group(2) else "")
    def letters(m: re.Match) -> str:     # "Exits A, C, D" -> "Exits A, C and D", whole
        ls = m.group(1).split(", ")
        return "Exits " + "\0".join(ls[:-1]) + " and " + ls[-1]

    text = re.sub(r"\bExits ([A-Z](?:, [A-Z])+)\b", letters, label)
    parts = [p.strip() for p in text.split(",")]
    keep = [p for p in parts if p and not _TRAINS.search(p) and "elevator" not in p.lower()
            and not p.lower().startswith(("path to", "opposite platform"))]
    return ", ".join(keep).replace(" & ", " and ").replace("\0", ", ") if keep else None


def station_code(stop_id: str | None) -> str | None:
    """The WMATA station code of a Metrorail platform stop ("PF_A03_1" -> "A03")."""
    m = re.match(r"^PF_([A-Z]\d{2})_", stop_id or "")
    return m.group(1) if m else None


def norm(name: str | None) -> str:
    """A station name for matching: "L’Enfant Plaza (Lower Level)" -> "l enfant plaza"."""
    s = unicodedata.normalize("NFKD", name or "").replace("’", "'").lower()
    s = re.sub(r"\((upper|lower) level\)", "", s)
    for long, short in (("avenue", "ave"), ("street", "st"), ("road", "rd"),
                        ("boulevard", "blvd"), ("square", "sq")):
        s = re.sub(rf"\b{long}\b", short, s)
    return re.sub(r"[^a-z0-9]+", " ", s).strip()


# -- reading the tables -----------------------------------------------------------------
def layout(db, code: str) -> sqlite3.Row | None:
    try:
        return db.conn.execute("SELECT * FROM platform_layouts WHERE code = ?",
                               (code,)).fetchone()
    except sqlite3.Error:
        return None


def egresses(db, code: str, side: str) -> list[dict]:
    rows = db.conn.execute("SELECT * FROM platform_egresses WHERE code = ? AND side IN (?, "
                           "'both') ORDER BY x", (code, side)).fetchall()
    return [dict(r) for r in rows]


def doors(db) -> list[tuple[int, float]]:
    try:
        return [(r["car"], r["x"]) for r in db.conn.execute("SELECT car, x FROM platform_doors")]
    except sqlite3.Error:
        return []


def flipped(lay, side: str) -> bool:
    """True when the 1st car stops at the right end of the diagram."""
    if lay["platform_type"] == "Terminus WB":
        return False
    if lay["platform_type"] == "Terminus EB":
        return True
    return side == "eb"


def car_at(door_xs: list[tuple[int, float]], x: float, flip: bool) -> int:
    """The car whose doors stop nearest platform position ``x``."""
    at = 73 - x if flip else x
    return min(door_xs, key=lambda d: abs(d[1] - at))[0]


# -- which track ------------------------------------------------------------------------
def _dirs(text: str | None) -> list[str]:
    return [norm(t) for t in (text or "").split("/") if norm(t)]


def _hits(name: str, dirs: list[str]) -> bool:
    n = norm(name)
    return bool(n) and any(d.startswith(n) or n.startswith(d) for d in dirs)


def arrival_side(lay, ahead: list[str], behind: list[str]) -> str | None:
    """Which track ("wb" | "eb") a train heading toward ``ahead`` (its headsign, the
    line's end it's running to) and away from ``behind`` stops on."""
    if lay["platform_type"] == "Terminus WB":
        return "wb"
    if lay["platform_type"] == "Terminus EB":
        return "eb"
    wb, eb = _dirs(lay["wb_dir"]), _dirs(lay["eb_dir"])
    for name in ahead:
        w, e = _hits(name, wb), _hits(name, eb)
        if w != e:
            return "wb" if w else "eb"
    for name in behind:
        w, e = _hits(name, wb), _hits(name, eb)
        if w != e:
            return "eb" if w else "wb"
    return None


def _names(db, code: str) -> list[str]:
    """Every name a station goes by: WMATA's and the diagram's ("Downtown Largo",
    "Largo")."""
    out = []
    row = db.conn.execute("SELECT name FROM stations WHERE code = ?", (code,)).fetchone()
    if row:
        out.append(row["name"])
    lay = layout(db, code)
    if lay:
        out += [n for n in (lay["name"], lay["name_alt"]) if n]
    return out


def line_ends(db, board: str, alight: str) -> tuple[list[str], list[str]]:
    """Names of the stations at the end of the line a train from ``board`` to ``alight``
    is heading toward, and of the ends behind it."""
    ahead, behind = [], []
    rows = db.conn.execute(
        "SELECT a.line_code, a.seq AS sa, b.seq AS sb FROM rail_line_stops a "
        "JOIN rail_line_stops b ON b.line_code = a.line_code "
        "WHERE a.station_code = ? AND b.station_code = ?", (board, alight)).fetchall()
    for r in rows:
        first, last = db.conn.execute(
            "SELECT MIN(seq), MAX(seq) FROM rail_line_stops WHERE line_code = ?",
            (r["line_code"],)).fetchone()
        end_seq, back_seq = (last, first) if r["sb"] > r["sa"] else (first, last)
        for seq, into in ((end_seq, ahead), (back_seq, behind)):
            code = db.conn.execute("SELECT station_code FROM rail_line_stops WHERE "
                                   "line_code = ? AND seq = ?", (r["line_code"], seq)).fetchone()
            if code:
                into.extend(_names(db, code[0]))
    return ahead, behind


# -- which exit -------------------------------------------------------------------------
def _words(text: str | None, drop: set[str]) -> set[str]:
    words = set(re.findall(r"[a-z0-9]+", norm(text)))
    return {w for w in words if w not in STOP_WORDS and w not in drop}


def _letters(text: str | None) -> set[str]:
    """Lettered exits: "Entrance D - 7th & F St" -> {D}; "Exits A, C, D" -> {A, C, D}."""
    m = re.search(r"\b(?:Entrance|Exits?)\s+([A-Z](?:\s*(?:,|&|and)\s*[A-Z])*)\b", text or "")
    return set(re.findall(r"[A-Z]", m.group(1))) if m else set()


def diagram_x(lay, station: tuple[float, float] | None,
              point: tuple[float, float] | None) -> float | None:
    """Roughly where ``point`` lies along the platform as drawn (the diagram's north
    arrow turns a compass direction into left or right)."""
    if not station or not point or (lay["compass_n"] or "") not in COMPASS:
        return None
    phi = math.radians(COMPASS[lay["compass_n"]])
    dn = (point[0] - station[0]) * 111_320
    de = (point[1] - station[1]) * 111_320 * math.cos(math.radians(station[0]))
    return max(0.5, min(72.5, 36.5 + (dn * math.sin(phi) + de * math.cos(phi)) / M_PER_X))


def _pick_label(groups: dict[str, list[dict]], door: dict | None, drop: set[str],
                x: float | None) -> str | None:
    """The labelled way out that leads to ``door`` (a GTFS entrance): by its letter, then
    by street names in common, then by which end of the platform it's nearest."""
    labels = [lab for lab in groups if lab]     # unlabelled icons: no telling where to
    if not labels:
        return None
    if door:
        name = door.get("name") or ""
        letters = _letters(name)
        hit = [lab for lab in labels if letters & _letters(lab)]
        if hit:
            labels = hit
        else:
            words = _words(re.sub(r"^\s*Entrance\s+[A-Z]\b", "", name), drop)
            score = {lab: len(words & _words(lab, drop)) for lab in labels}
            top = max(score.values())
            if top:
                labels = [lab for lab in labels if score[lab] == top]
        if len(labels) == 1:
            return labels[0]
    if x is not None:              # still several: the one at that end of the platform
        return min(labels, key=lambda lab: min(abs(e["x"] - x) for e in groups[lab]))
    return None


def _street_label(label: str | None) -> bool:
    return not label or label.strip().lower() != "opposite platform"


def exit_choice(lay, egs: list[dict], door_xs, side: str, *, door: dict | None = None,
                lift: dict | None = None, toward: tuple[float, float] | None = None,
                station: tuple[float, float] | None = None,
                drop: set[str] = frozenset()) -> dict | None:
    """The car for leaving the station by ``door`` (or toward ``toward``): an escalator
    when there is one (then the preferred stairs), and the car for the elevator."""
    flip = flipped(lay, side)
    walks = [e for e in egs if e["icon"] != "el" and _street_label(e["label"])]
    lifts = [e for e in egs if e["icon"] == "el"
             and "platform only" not in (e["label"] or "").lower()
             and (e["label"] or "").strip().lower() != "opposite platform"]
    if not walks:
        return None
    x = diagram_x(lay, station, toward)
    groups: dict[str, list[dict]] = {}
    for e in walks:
        groups.setdefault(e["label"] or "", []).append(e)
    label = None
    if len(groups) > 1:
        label = _pick_label(groups, door, drop, x)
        if label is None:
            return None             # several ways out and no telling which: say nothing
        walks = groups[label]
    elif walks[0]["label"]:
        label = walks[0]["label"]
    best = (next((e for e in walks if e["icon"] == "esc" and e["preferred"]), None)
            or next((e for e in walks if e["preferred"]), None)
            or next((e for e in walks if e["icon"] == "esc"), None)
            or walks[0])
    out = {"purpose": "exit", "car": car_at(door_xs, best["x"], flip),
           "kind": KIND[best["icon"]], "x": best["x"]}
    if lifts:
        lift_groups: dict[str, list[dict]] = {}
        for e in lifts:
            lift_groups.setdefault(e["label"] or "", []).append(e)
        pick = lifts[0]
        if len(lift_groups) > 1:
            lab = _pick_label(lift_groups, lift or door, drop, x)
            if lab is not None:
                pick = lift_groups[lab][0]
        elif label and len(lifts) > 1:
            pick = min(lifts, key=lambda e: abs(e["x"] - best["x"]))
        out["elevator_car"] = car_at(door_xs, pick["x"], flip)
        out["elevator_x"] = pick["x"]
    return finish(out, label)


def transfer_choice(lay, egs: list[dict], door_xs, side: str, next_lines: set[str],
                    next_ahead: list[str]) -> dict | None:
    """The car for changing to another line at a two-level station, when the diagram
    labels the way to it ("RD Trains to Glenmont", "All BL/OR/SV Trains")."""
    flip = flipped(lay, side)

    def leads(e: dict) -> bool:
        m = _TRAINS.search(e["label"] or "")
        if not m or not set(m.group(1).split("/")) & next_lines:
            return False
        return not m.group(2) or any(_hits(n, _dirs(m.group(2))) for n in next_ahead)

    walks = [e for e in egs if e["icon"] != "el" and leads(e)]
    if not walks:
        return None
    best = next((e for e in walks if e["icon"] == "esc"), walks[0])
    out = {"purpose": "transfer", "car": car_at(door_xs, best["x"], flip),
           "kind": KIND[best["icon"]], "x": best["x"]}
    lifts = [e for e in egs if e["icon"] == "el"
             and re.search(r"platform|all destinations", e["label"] or "", re.I)
             and "street" not in (e["label"] or "").lower()] \
        or [e for e in egs if e["icon"] == "el" and leads(e)]
    if lifts:
        out["elevator_car"] = car_at(door_xs, lifts[0]["x"], flip)
        out["elevator_x"] = lifts[0]["x"]
    return finish(out, best["label"])


# -- the planner's legs -----------------------------------------------------------------
def _together(db, code: str) -> set[str]:
    row = db.conn.execute("SELECT together_codes FROM stations WHERE code = ?",
                          (code,)).fetchone()
    return {code, *json.loads(row["together_codes"] or "[]")} if row else {code}


def _ll(pt: dict | None) -> tuple[float, float] | None:
    if pt and pt.get("lat") is not None and pt.get("lon") is not None:
        return (pt["lat"], pt["lon"])
    return None


def _lines_of(db, code: str) -> set[str]:
    row = db.conn.execute("SELECT line_codes FROM stations WHERE code = ?", (code,)).fetchone()
    return set(json.loads(row["line_codes"] or "[]")) if row else set()


def leg_car(db, leg: dict, nxt: dict | None, toward: tuple[float, float] | None,
            door_xs=None) -> dict | None:
    """Car advice for one Metrorail ride: for changing to ``nxt`` (the next ride, when
    it's another Metro line at the same station) or for leaving toward ``toward``."""
    board, alight = (station_code((leg.get(k) or {}).get("stop_id")) for k in ("board", "alight"))
    lay = layout(db, alight) if board and alight else None
    door_xs = door_xs if door_xs is not None else doors(db)
    if not lay or not door_xs:
        return None
    ahead, behind = line_ends(db, board, alight)
    side = arrival_side(lay, [leg.get("headsign") or "", *ahead], behind)
    if side is None:
        return None
    egs = egresses(db, alight, side)
    nxt_board = station_code((nxt or {}).get("board", {}).get("stop_id")) if nxt else None
    if nxt_board and nxt_board in _together(db, alight):
        if nxt_board == alight:
            return None             # same platform level: nothing to walk to
        nxt_alight = station_code((nxt.get("alight") or {}).get("stop_id"))
        n_ahead = line_ends(db, nxt_board, nxt_alight)[0] if nxt_alight else []
        lines = _lines_of(db, nxt_board)
        return transfer_choice(lay, egs, door_xs, side, lines,
                               [nxt.get("headsign") or "", *n_ahead])
    from transit_mcp.walking import entrances, pick_entrance

    st = db.conn.execute("SELECT lat, lon FROM stations WHERE code = ?", (alight,)).fetchone()
    door = lift = None
    if toward:
        door, lift = pick_entrance(entrances(db, "wmata", leg["alight"]["stop_id"]), toward)
    drop = set(re.findall(r"[a-z0-9]+", " ".join(norm(n) for n in _names(db, alight))))
    out = exit_choice(lay, egs, door_xs, side, door=door, lift=lift, toward=toward,
                      station=(st["lat"], st["lon"]) if st and st["lat"] else None,
                      drop=drop)
    if out and door:
        # Which street entrance the trip leaves by (GTFS ids): the 3D guides draw the way there.
        out["entrance"] = door.get("stop_id")
        step_free = door if door.get("elevator") else lift
        if step_free:
            out["elevator_entrance"] = step_free.get("stop_id")
    return out


def annotate(db, legs: list[dict], destination: tuple[float, float] | None) -> None:
    """Add ``car`` advice to each Metrorail ride in a trip's legs (in place)."""
    door_xs = doors(db)
    if not door_xs:
        return
    for i, leg in enumerate(legs):
        if leg.get("mode") != "ride" or not station_code((leg.get("board") or {}).get("stop_id")):
            continue
        nxt = next((x for x in legs[i + 1:] if x.get("mode") == "ride"), None)
        # Where the rider heads after getting off: the next ride's stop, else the end
        # of the trip (or where a bike or car leg after it goes).
        if nxt:
            toward = _ll(nxt.get("board"))
        else:
            toward = destination or next(
                (_ll(x.get("to")) for x in legs[i + 1:] if _ll(x.get("to"))), None)
        try:
            car = leg_car(db, leg, nxt, toward, door_xs)
            sides = leg_platforms(db, leg)
        except sqlite3.Error:
            car = sides = None
        if car:
            leg["car"] = car
        if sides:
            leg["platforms"] = sides
        if not nxt:
            _airline_cars(db, leg, legs[i + 1:], door_xs)


def _airline_cars(db, leg: dict, after: list[dict], door_xs) -> None:
    """At an airport whose way through the station depends on the airline (Reagan
    National: American at the north end, everyone else the south), car advice for each:
    ``leg["car_choices"]``, with ``leg["car"]`` the default's."""
    exits = next((x["airport"].get("exits") for x in after if x.get("airport")), None)
    if not exits:
        return
    from transit_mcp.walking import entrances

    ents = {e["stop_id"]: e for e in entrances(db, "wmata", leg["alight"]["stop_id"])}
    choices = []
    for ex in exits:
        ent = ents.get(ex["entrance"])
        try:
            car = leg_car(db, leg, None, (ent["lat"], ent["lon"]), door_xs) if ent else None
        except sqlite3.Error:
            car = None
        if not car:
            return                  # all or nothing: half the airlines' advice would mislead
        choices.append({"who": ex["who"], "default": ex["default"], "car": car})
    leg["car_choices"] = choices
    leg["car"] = next(c["car"] for c in choices if c["default"])


def leg_platforms(db, leg: dict) -> dict | None:
    """Which track the ride uses at each end, in u/eable2's terms (``wb`` or ``eb``), with
    the station level's code: the 3D station guides pick the train to show from it."""
    board, alight = (station_code((leg.get(k) or {}).get("stop_id")) for k in ("board", "alight"))
    if not board or not alight:
        return None
    ahead, behind = line_ends(db, board, alight)
    out = {}
    for end, code in (("board", board), ("alight", alight)):
        lay = layout(db, code)
        side = arrival_side(lay, [leg.get("headsign") or "", *ahead], behind) if lay else None
        if side:
            out[end] = {"code": code, "side": side}
    return out or None


def finish(out: dict, label: str | None) -> dict:
    """Add the rider-facing words: ``to`` (where the stairs lead) and ``text``."""
    out["to"] = clean_label(label, out["purpose"])
    to = f" to {out['to']}" if out["to"] else ""
    text = f"Ride in {car_words(out['car'])}. It stops by the {out['kind']}{to}."
    lift = out.get("elevator_car")
    if lift:
        text += (" The elevator is there too." if lift == out["car"]
                 else f" The elevator is by {car_words(lift)}.")
    out["text"] = text
    return out


def advice_words(car: dict) -> str:
    """The advice for an LLM to pass on, with where it comes from."""
    return f"{car['text']} ({SOURCE})"


# -- a station's whole guide (MCP tool) -------------------------------------------------
PLATFORMS = {"Island": "one platform between the two tracks",
             "Side": "a separate platform for each direction",
             "Gap Island": "separate platforms for the two directions",
             "Terminus WB": "the end of the line", "Terminus EB": "the end of the line"}
HOW_TO_FIND = ("The front car stops at the end of the platform the train is heading toward. "
               "The platform edge has 72 pairs of flashing lights; each of the 8 cars lines "
               "up with 9 of them, so the 3rd car from the front stops at light pairs 19-27 "
               "counted from that end.")


def platform_guide(db, station: str, toward: str | None = None) -> dict | None:
    """Where each escalator, stairway and elevator is on a station's platforms, as the car
    of the train that stops by it, for trains each way; and the street entrances."""
    from transit_mcp.retrieval.queries import resolve_station
    from transit_mcp.walking import entrances

    st = resolve_station(db, station)
    door_xs = doors(db)
    if not st or not door_xs:
        return None
    levels = []
    for code in sorted(_together(db, st["code"])):
        lay = layout(db, code)
        if not lay:
            continue
        sides = {"Terminus WB": ["wb"], "Terminus EB": ["eb"]}.get(lay["platform_type"],
                                                                   ["wb", "eb"])
        tracks = []
        for side in sides:
            dirs = lay["wb_dir"] if side == "wb" else lay["eb_dir"]
            if toward and len(sides) > 1 and not _hits(toward, _dirs(dirs)):
                continue
            flip = flipped(lay, side)
            stops = [{"car": car_at(door_xs, e["x"], flip), "kind": KIND[e["icon"]],
                      "to": clean_label(e["label"], "exit"),
                      "to_trains": clean_label(e["label"], "transfer"),
                      "nearest_the_way_out": bool(e["preferred"])}
                     for e in egresses(db, code, side)]
            stops.sort(key=lambda s: (s["car"], s["kind"]))
            tracks.append({
                "trains": ("all trains end here" if len(sides) == 1
                           else f"trains toward {(dirs or '?').replace('/', ' or ')}"),
                "by_car": [{k: v for k, v in s.items() if v not in (None, False)}
                           for s in stops]})
        levels.append({"level": lay["name"], "lines": sorted(_lines_of(db, code)),
                       "platform": PLATFORMS.get(lay["platform_type"]), "tracks": tracks})
    if toward and any(lv["tracks"] for lv in levels):   # only the levels going that way
        levels = [lv for lv in levels if lv["tracks"]]
    elif toward:                                         # no such direction: show all
        return platform_guide(db, station)
    if not levels:
        return None
    plat = db.conn.execute("SELECT stop_id FROM gtfs_stops WHERE feed_id = 'wmata' AND "
                           "stop_id LIKE ? LIMIT 1", (f"PF_{st['code']}_%",)).fetchone()
    doors_out = entrances(db, "wmata", plat["stop_id"]) if plat else []
    return {"station": st["name"], "levels": levels,
            "cars": "Cars are counted from the front of the train (1 = front, 8 = last).",
            "how_to_find_your_car": HOW_TO_FIND,
            "street_entrances": [{"name": d["name"], "elevator": d["elevator"]}
                                 for d in doors_out],
            "source": SOURCE + "; street entrances from WMATA's GTFS"}
