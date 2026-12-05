"""Turn the downloaded GTFS feeds into Colorado-only map layers.

    python coco/tools/build_transit.py          (needs shapely)

Reads coco/feeds/*.zip and coco/data/colorado.geojson; writes to coco/data/:
  transit_routes.geojson  one feature per route, its shapes clipped to Colorado
  transit_stops.geojson   stops in Colorado served by those routes
  agencies.json           agencies shown, with colors and counts (for the legend)

A route is kept only if it serves a fixed stop inside Colorado. That keeps just the
Amtrak, Greyhound and FlixBus routes that serve the state, and leaves out on-demand
(GTFS-Flex zone) services.
"""
from __future__ import annotations

import csv
import io
import json
import math
import zipfile
from collections import defaultdict
from pathlib import Path

from shapely import prepared
from shapely.geometry import LineString, MultiLineString, Point, mapping, shape
from shapely.ops import unary_union

ROOT = Path(__file__).resolve().parents[1]
FEEDS, DATA = ROOT / "feeds", ROOT / "data"
SIMPLIFY = 0.00008      # degrees, about 7-9 m: invisible on screen, much smaller files
DUP_BUFFER = 0.0003     # about 30 m: a route's shapes that run on top of each other
# Bus shape points farther apart than this are a straight-line jump, not a road. Real
# straight highways on the plains have points up to ~23 km apart (I-70, US-287, US-50);
# FlixBus/Greyhound's bogus jumps from Glenwood Springs to Utah are 248 and 374 km.
MAX_JUMP_KM = 50.0
MIN_RUN_KM = 1.0        # road-following pieces shorter than this, left between jumps, are dropped
MODES = {"0": "light_rail", "1": "subway", "2": "rail", "3": "bus", "4": "ferry",
         "5": "cable_tram", "6": "aerial_lift", "7": "funicular", "11": "trolleybus", "12": "monorail"}
# Fallbacks when a feed gives no usable route_color, keyed by agency name.
AGENCY_COLORS = {
    "Regional Transportation District": "#0076CE", "Transfort": "#00663E", "COLT": "#2B6CB0",
    "City of Loveland Transit": "#2B6CB0", "Easy Ride Transportation": "#6B4FA0",
    "Mountain Metro Transit": "#C8102E", "Mountain Metropolitan Transit": "#C8102E", "Pueblo Transit": "#B5651D", "Bustang Outrider": "#2E7D32",
    "Colorado Department of Transportation": "#1B5E20", "Envida": "#7B3F98",
    "Via Mobility Services": "#00838F", "Gallop": "#1565C0", "Kimball County Transit Service": "#6D4C41",
    "City of Fountain Transit": "#00796B", "Amtrak": "#1D5A87", "FlixBus-us": "#73D700",
    "Greyhound-us": "#0A4F9E",
}
DEFAULT_COLOR = "#5B6770"
# Drawn and listed first; their stops show from statewide zoom. 1 intercity, 2 rail, 3 local bus.
INTERCITY = {"Amtrak", "Greyhound", "FlixBus", "Bustang", "Bustang Outrider"}


def tier(agency: str, mode: str) -> int:
    return 1 if agency in INTERCITY else 2 if mode in ("rail", "light_rail", "subway") else 3


def read(zf: zipfile.ZipFile, name: str):
    match = [n for n in zf.namelist() if n.rsplit("/", 1)[-1] == name]
    if not match:
        return
    with zf.open(match[0]) as f:
        yield from csv.DictReader(io.TextIOWrapper(f, "utf-8-sig"))


# Feed agency names as riders know them.
DISPLAY = {"Regional Transportation District": "RTD", "Colorado Department of Transportation": "Bustang",
           "FlixBus-us": "FlixBus", "Greyhound-us": "Greyhound", "COLT": "COLT (Loveland)",
           "Gallop": "GET (Greeley-Evans)", "Kimball County Transit Service": "Kimball County Transit"}


def luminance(hexcolor: str) -> float:
    ch = [int(hexcolor[i:i + 2], 16) / 255 for i in (0, 2, 4)]
    ch = [c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4 for c in ch]
    return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2]


def color(raw: str | None, agency: str) -> str:
    """The feed's route color, unless it is missing or too pale to see on the light map."""
    raw = (raw or "").strip().lstrip("#")
    if len(raw) == 6 and raw.upper() != "000000" and luminance(raw) < 0.55:
        return f"#{raw.upper()}"
    return AGENCY_COLORS.get(agency, DEFAULT_COLOR)


def rnd(geom):
    """GeoJSON geometry with coordinates rounded to 5 decimals (about 1 m)."""
    def r(c):
        return [r(x) for x in c] if isinstance(c[0], (list, tuple)) else [round(c[0], 5), round(c[1], 5)]
    g = mapping(geom)
    return {"type": g["type"], "coordinates": r(g["coordinates"])}


def km(a, b) -> float:
    """Great-circle distance in km between two (lon, lat) points."""
    p1, p2 = math.radians(a[1]), math.radians(b[1])
    h = math.sin((p2 - p1) / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(math.radians(b[0] - a[0]) / 2) ** 2
    return 12742 * math.asin(math.sqrt(h))


def km_along(pts) -> float:
    return sum(km(a, b) for a, b in zip(pts, pts[1:]))


def split_jumps(pts):
    """Cut a bus shape where consecutive points are more than MAX_JUMP_KM apart.

    Some intercity feeds (FlixBus/Greyhound) join their road-following pieces with
    straight lines hundreds of km long, which draw as ruler lines across the mountains.
    Those jumps are dropped; ordinary sparse points along straight highways are kept."""
    runs, cur = [], [pts[0]] if pts else []
    for a, b in zip(pts, pts[1:]):
        if km(a, b) > MAX_JUMP_KM:
            runs.append(cur)
            cur = [b]
        else:
            cur.append(b)
    runs.append(cur)
    return runs


def dedupe(lines: list[LineString]) -> list[LineString]:
    """Drop a shape when it mostly runs on top of a longer one already kept."""
    kept, cover = [], None
    for ln in sorted(lines, key=lambda g: -g.length):
        if cover is not None and ln.difference(cover).length < 0.1 * ln.length:
            continue
        kept.append(ln)
        b = ln.buffer(DUP_BUFFER)
        cover = b if cover is None else cover.union(b)
    return kept


def main() -> None:
    co = shape(json.load(open(DATA / "colorado.geojson", encoding="utf-8"))["geometry"])
    co_p = prepared.prep(co)
    routes_out, stops_out = [], []
    agencies = defaultdict(lambda: {"routes": 0, "stops": 0, "modes": set(), "feeds": set()})

    for z in sorted(FEEDS.glob("*.zip")):
        feed = z.stem
        zf = zipfile.ZipFile(z)
        ag_rows = list(read(zf, "agency.txt"))
        ag_name = {a.get("agency_id", ""): a["agency_name"].strip() for a in ag_rows}
        only_agency = ag_rows[0]["agency_name"].strip() if len(ag_rows) == 1 else None

        routes = {r["route_id"]: r for r in read(zf, "routes.txt")}
        trip_route, route_shapes = {}, defaultdict(set)
        for t in read(zf, "trips.txt"):
            trip_route[t["trip_id"]] = t["route_id"]
            if t.get("shape_id"):
                route_shapes[t["route_id"]].add(t["shape_id"])

        stops = {}
        for s in read(zf, "stops.txt"):
            if s.get("location_type", "") in ("", "0") and s.get("stop_lat") and s.get("stop_lon"):
                stops[s["stop_id"]] = s
        in_co = {sid for sid, s in stops.items() if co_p.contains(Point(float(s["stop_lon"]), float(s["stop_lat"])))}

        route_stops = defaultdict(set)
        for st in read(zf, "stop_times.txt"):
            rid = trip_route.get(st["trip_id"])
            sid = st.get("stop_id")
            if rid and sid in stops:
                route_stops[rid].add(sid)

        shapes = defaultdict(list)
        for p in read(zf, "shapes.txt"):
            shapes[p["shape_id"]].append((int(p["shape_pt_sequence"]), float(p["shape_pt_lon"]), float(p["shape_pt_lat"])))

        for rid, r in routes.items():
            agency = ag_name.get(r.get("agency_id", ""), only_agency) or only_agency or feed
            fallback = agency
            agency = DISPLAY.get(agency, agency)
            served = route_stops[rid] & in_co
            if not served:
                continue
            mode = MODES.get(r.get("route_type", "3"), "bus")
            col = color(r.get("route_color"), fallback)
            props = {"feed": feed, "agency": agency, "route_id": rid,
                     "short": (r.get("route_short_name") or "").strip(),
                     "long": (r.get("route_long_name") or "").strip(),
                     "mode": mode, "tier": tier(agency, mode), "color": col,
                     "text": "#" + r["route_text_color"].strip().lstrip("#").upper() if (r.get("route_text_color") or "").strip() else "",
                     "url": (r.get("route_url") or "").strip()}
            a = agencies[agency]
            a["modes"].add(mode); a["feeds"].add(feed); a.setdefault("color", AGENCY_COLORS.get(fallback, col))

            lines = []
            for sh in route_shapes[rid]:
                pts = [(x, y) for _, x, y in sorted(shapes.get(sh, []))]
                runs = split_jumps(pts) if mode == "bus" else [pts]
                lines += [LineString(r).simplify(SIMPLIFY) for r in runs if len(r) >= 2 and km_along(r) >= MIN_RUN_KM]
            geom = None
            if lines:
                clipped = unary_union(dedupe(lines)).intersection(co)
                parts = [g for g in getattr(clipped, "geoms", [clipped]) if g.geom_type == "LineString" and not g.is_empty]
                if parts:
                    geom = parts[0] if len(parts) == 1 else MultiLineString(parts)
            if geom is not None:
                routes_out.append({"type": "Feature", "properties": props, "geometry": rnd(geom)})
                a["routes"] += 1

            for sid in served:
                stops_out.append((feed, sid, stops[sid], agency, props))

    # One stop feature per (feed, stop), listing the routes that serve it.
    merged = {}
    for feed, sid, s, agency, props in stops_out:
        key = (feed, sid)
        m = merged.setdefault(key, {"s": s, "agency": agency, "routes": [], "modes": set(), "tier": 9})
        if props["tier"] < m["tier"]:       # outline in the color of its most important route
            m["tier"], m["color"] = props["tier"], props["color"]
        m["routes"].append(props["short"] or props["long"])
        m["modes"].add(props["mode"])
    stop_feats = []
    for (feed, sid), m in merged.items():
        s = m["s"]
        mode = next((x for x in ("rail", "light_rail", "subway") if x in m["modes"]), "bus")
        stop_feats.append({"type": "Feature",
                           "properties": {"feed": feed, "agency": m["agency"], "name": s["stop_name"].strip(),
                                          "mode": mode, "tier": m["tier"], "color": m["color"], "routes": " · ".join(sorted(set(m["routes"])))},
                           "geometry": {"type": "Point", "coordinates": [round(float(s["stop_lon"]), 5), round(float(s["stop_lat"]), 5)]}})
        agencies[m["agency"]]["stops"] += 1

    # Rail and intercity lines draw above local buses.
    routes_out.sort(key=lambda f: -f["properties"]["tier"])
    stop_feats.sort(key=lambda f: -f["properties"]["tier"])
    for name, feats in (("transit_routes", routes_out), ("transit_stops", stop_feats)):
        with open(DATA / f"{name}.geojson", "w", encoding="utf-8") as f:
            json.dump({"type": "FeatureCollection", "features": feats}, f, separators=(",", ":"))
    ag = [{"name": k, "tier": min(tier(k, m) for m in v["modes"]), "color": v.get("color", DEFAULT_COLOR), "routes": v["routes"], "stops": v["stops"], "modes": sorted(v["modes"]), "feeds": sorted(v["feeds"])}
          for k, v in sorted(agencies.items()) if v["routes"]]
    json.dump(ag, open(DATA / "agencies.json", "w", encoding="utf-8"), indent=1)

    for a in ag:
        print(f"{a['name']:40} routes={a['routes']:4} stops={a['stops']:5} {','.join(a['modes'])}")
    for name in ("transit_routes", "transit_stops"):
        print(f"{name}: {(DATA / f'{name}.geojson').stat().st_size / 1e6:.2f} MB")


if __name__ == "__main__":
    main()
