"""Turn the downloaded GTFS feeds into Colorado-only map layers.

    python coco/tools/build_transit.py          (needs shapely)

Reads coco/feeds/*.zip and coco/data/colorado.geojson; writes to coco/data/:
  transit_routes.geojson  one feature per route, its shapes clipped to Colorado
  transit_stops.geojson   stops in Colorado served by those routes
  agencies.json           agencies shown, with colors and counts (for the legend)

A route is kept only if it serves a fixed stop inside Colorado. That keeps just the
Amtrak, Greyhound and FlixBus routes that serve the state, and leaves out on-demand
(GTFS-Flex zone) services.

Some feeds' shapes stop short of the stops their trips make (Greyhound's shapes in the
FlixBus feed end at Vail or Frisco although the buses run on to Denver), or join pieces
with straight jumps that are dropped here. Where a route's own shape doesn't join two
consecutive stops of a trip, the gap is filled with the road path that the intercity
agencies' own GTFS shapes trace along that corridor (Bustang's I-70 line, for one), or,
where no feed traces it, along OpenStreetMap's main roads (coco/osm/roads.json, fetched
with tools/roads.q). Only the drawing between two stops comes from there: which routes
run and which stops they make are always the feeds'. Gaps left are listed at the end.
"""
from __future__ import annotations

import csv
import heapq
import io
import json
import math
import zipfile
from collections import defaultdict
from pathlib import Path

from shapely import prepared
from shapely.geometry import LineString, MultiLineString, Point, mapping, shape
from shapely.ops import nearest_points, unary_union
from shapely import segmentize
from shapely.strtree import STRtree

ROOT = Path(__file__).resolve().parents[1]
FEEDS, DATA = ROOT / "feeds", ROOT / "data"
ROADS = ROOT / "osm" / "roads.json"      # main roads in and around Colorado (tools/roads.q)
SIMPLIFY = 0.00008      # degrees, about 7-9 m: invisible on screen, much smaller files
DUP_BUFFER = 0.0003     # about 30 m: a route's shapes that run on top of each other
# Bus shape points farther apart than this are a straight-line jump, not a road. Real
# straight highways on the plains have points up to ~23 km apart (I-70, US-287, US-50);
# FlixBus/Greyhound's bogus jumps from Glenwood Springs to Utah are 248 and 374 km.
MAX_JUMP_KM = 50.0
MIN_RUN_KM = 1.0        # road-following pieces shorter than this, left between jumps, are dropped
JOIN_M = 300            # two stops count as joined when the route's line passes within this of both
SNAP_KM = 2.0           # a stop joins the corridor network at its nearest shape point within this
LINK_KM = 0.15          # shape points of different routes this close are treated as one road
DETOUR = (1.6, 10.0)    # a filled path may be at most 1.6x the straight distance + 10 km
ROAD_COST = 1.15        # OSM roads cost a little more, so the feeds' own bus paths win
OFF_LINE_KM = 1.5       # a stop this close to its route's line counts as on it
DENSIFY = 0.001         # degrees (~100 m): longest gap between points of a line in the network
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
    "Greyhound-us": "#0A4F9E", "Road Runner Transit": "#A4541C",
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
           "Gallop": "GET (Greeley-Evans)", "Kimball County Transit Service": "Kimball County Transit",
           "NECALG (Northeastern Colorado Association of Local Governments)": "NECALG"}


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
    """GeoJSON geometry with coordinates rounded to 5 decimals (about 1 m), without the
    repeated points and zero-length pieces that rounding leaves."""
    def line(cs):
        out = []
        for c in cs:
            q = [round(c[0], 5), round(c[1], 5)]
            if not out or q != out[-1]:
                out.append(q)
        return out if len(out) >= 2 else None
    g = mapping(geom)
    if g["type"] == "LineString":
        return {"type": "LineString", "coordinates": line(g["coordinates"])}
    parts = [p for p in (line(cs) for cs in g["coordinates"]) if p]
    return {"type": "MultiLineString", "coordinates": parts}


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


class Corridors:
    """A road network for filling gaps: the intercity agencies' bus shapes, plus main roads.

    Nodes are shape points and road points. Edges run along each shape and road; shape
    points of different routes within LINK_KM of each other are joined (the same road
    traced by two feeds), and so is each shape point to the nearest road point."""

    def __init__(self, lines: list[LineString], roads: list[list[tuple[float, float]]], quiet=False):
        self.pts, self.adj = [], defaultdict(list)

        def edge(i, j, cost=1.0):
            d = km(self.pts[i], self.pts[j]) * cost
            self.adj[i].append((j, d))
            self.adj[j].append((i, d))

        for ln in lines:
            if ln.is_empty or len(ln.coords) < 2 or ln.length == 0:
                continue
            base = len(self.pts)
            # Points at least every ~100 m, so lines that run side by side (two directions
            # of one street, or two feeds on one highway) find each other.
            self.pts += list(segmentize(ln, DENSIFY).coords)
            for i in range(base, len(self.pts) - 1):
                edge(i, i + 1)
        n_shape = len(self.pts)
        shape_tree = STRtree([Point(c) for c in self.pts[:n_shape]])
        link = LINK_KM / 85.0
        for i in range(n_shape):
            for j in shape_tree.query(Point(self.pts[i]).buffer(link)):
                j = int(j)
                if j > i + 1 and km(self.pts[i], self.pts[j]) <= LINK_KM:
                    edge(i, j)

        # Roads: points shared by two OSM ways have identical coordinates, so key on them.
        index = {}
        for way in roads:
            prev = None
            for c in way:
                k = (round(c[0], 6), round(c[1], 6))
                if k not in index:
                    index[k] = len(self.pts)
                    self.pts.append(k)
                cur = index[k]
                if prev is not None and prev != cur:
                    edge(prev, cur, ROAD_COST)
                prev = cur
        if len(self.pts) > n_shape:
            road_tree = STRtree([Point(c) for c in self.pts[n_shape:]])
            for i in range(n_shape):
                j = n_shape + int(road_tree.nearest(Point(self.pts[i])))
                if km(self.pts[i], self.pts[j]) <= LINK_KM:
                    edge(i, j)
        self.tree = STRtree([Point(c) for c in self.pts])
        if not quiet:
            print(f"corridor network: {n_shape} shape points, {len(self.pts) - n_shape} road points")

    def nearest(self, p, limit=SNAP_KM):
        j = int(self.tree.nearest(Point(p)))
        return j if km(self.pts[j], p) <= limit else None

    def _route(self, s, t, limit):
        dist, prev, pq = {s: 0.0}, {}, [(0.0, s)]
        while pq:
            d, u = heapq.heappop(pq)
            if u == t:
                break
            if d > dist[u] or d > limit:
                continue
            for v, w in self.adj[u]:
                nd = d + w
                if nd < dist.get(v, 1e18):
                    dist[v], prev[v] = nd, u
                    heapq.heappush(pq, (nd, v))
        if t not in dist or dist[t] > limit:
            return None
        out = [t]
        while out[-1] != s:
            out.append(prev[out[-1]])
        return [self.pts[i] for i in reversed(out)]

    def path(self, a, b, a_in=True, b_in=True):
        """Road coordinates from stop a to stop b, or None when there is no sensible path.

        When one stop is outside Colorado and beyond the network, the path runs from the
        stop inside toward it as far as the network reaches (past the state line), which
        is all the map draws anyway."""
        s, t = self.nearest(a), self.nearest(b)
        if s is not None and t is not None:
            found = self._route(s, t, DETOUR[0] * km(a, b) + DETOUR[1])
            if found:
                return found
        if a_in == b_in:
            return None
        inside, outside = (a, b) if a_in else (b, a)
        s = self.nearest(inside)
        if s is None:
            return None
        # Search out from the stop inside and aim for the reachable point nearest the far
        # stop (a nearest point picked blindly may sit on a piece the network can't reach).
        limit = DETOUR[0] * km(inside, outside) + DETOUR[1]
        dist, pq, best = {s: 0.0}, [(0.0, s)], (km(inside, outside), None)
        while pq:
            d, u = heapq.heappop(pq)
            if d > dist[u]:
                continue
            gap = km(self.pts[u], outside)
            if gap < best[0] and d <= DETOUR[0] * km(inside, self.pts[u]) + DETOUR[1]:
                best = (gap, u)
            for v, w in self.adj[u]:
                nd = d + w
                if nd <= limit and nd < dist.get(v, 1e18):
                    dist[v] = nd
                    heapq.heappush(pq, (nd, v))
        if best[1] is None:
            return None             # the network gets no closer to the far stop
        found = self._route(s, best[1], limit)
        if found and not a_in:
            found.reverse()
        return found


def joined_directly(own, a, b) -> bool:
    """Whether the route's own line links two stops by a reasonably direct path (a route
    made of many corridors can join two stops only the long way round)."""
    return own is not None and own.path(a, b) is not None


def joined(lines, cover, a, b) -> bool:
    """Whether one piece of the route's buffered line holds both stops (each stop moved
    onto the line first, when it is within OFF_LINE_KM: bus bays sit off the road)."""
    def on_line(p):
        q = nearest_points(lines, Point(p))[0]
        return q if km((q.x, q.y), p) <= OFF_LINE_KM else Point(p)
    pa, pb = on_line(a), on_line(b)
    return any(part.contains(pa) and part.contains(pb) for part in getattr(cover, "geoms", [cover]))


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


def hops(seqs, stops, co_p):
    """Distinct consecutive stop pairs of a route's trips that touch Colorado."""
    out = {}
    for seq in seqs:
        for x, y in zip(seq, seq[1:]):
            if x == y or (x, y) in out or (y, x) in out:
                continue
            a = (float(stops[x]["stop_lon"]), float(stops[x]["stop_lat"]))
            b = (float(stops[y]["stop_lon"]), float(stops[y]["stop_lat"]))
            a_in, b_in = co_p.contains(Point(a)), co_p.contains(Point(b))
            if a_in or b_in:
                out[(x, y)] = (a, b, stops[x]["stop_name"].strip(), stops[y]["stop_name"].strip(), a_in, b_in)
    return list(out.values())


def main() -> None:
    co = shape(json.load(open(DATA / "colorado.geojson", encoding="utf-8"))["geometry"])
    co_p = prepared.prep(co)
    routes_out, stops_out, pending = [], [], []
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

        route_stops, trip_seq = defaultdict(set), defaultdict(list)
        for st in read(zf, "stop_times.txt"):
            rid = trip_route.get(st["trip_id"])
            sid = st.get("stop_id")
            if rid and sid in stops:
                route_stops[rid].add(sid)
                trip_seq[st["trip_id"]].append((int(st["stop_sequence"]), sid))
        patterns = defaultdict(set)     # route -> distinct stop sequences its trips make
        for tid, seq in trip_seq.items():
            patterns[trip_route[tid]].add(tuple(sid for _, sid in sorted(seq)))
        del trip_seq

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
            pending.append(dict(props=props, lines=dedupe(lines) if lines else [], mode=mode,
                                hops=hops(patterns[rid], stops, co_p)))

            for sid in served:
                stops_out.append((feed, sid, stops[sid], agency, props))

    # Fill the gaps in each bus route's line from the intercity corridor network.
    roads = []
    if ROADS.is_file():
        roads = [[(g["lon"], g["lat"]) for g in w["geometry"]]
                 for w in json.load(open(ROADS, encoding="utf-8"))["elements"] if w.get("geometry")]
    else:
        print(f"note: {ROADS} not found; gaps are filled from the feeds' shapes only")
    net = Corridors([ln for r in pending if r["props"]["tier"] == 1 and r["mode"] == "bus" for ln in r["lines"]], roads)
    unfilled, filled = [], []
    for r in pending:
        props, lines = r["props"], r["lines"]
        name = f"{props['agency']} {props['short'] or props['long']}"
        if r["mode"] == "bus" and r["hops"]:
            whole = unary_union(lines) if lines else None
            cover = whole.buffer(JOIN_M / 85000) if lines else None
            own = Corridors(lines, [], quiet=True) if lines else None
            for a_, b_, na, nb, a_in, b_in in r["hops"]:
                if a_in and b_in:
                    if joined_directly(own, a_, b_):
                        continue
                elif cover is not None and joined(whole, cover, a_, b_):
                    continue
                # Only intercity routes borrow corridor roads; a local route's gap is reported.
                path = net.path(a_, b_, a_in, b_in) if props["tier"] == 1 else None
                if path and len(path) >= 2:
                    ln = LineString(path)
                    lines.append(ln.simplify(SIMPLIFY))
                    whole = ln if whole is None else unary_union([whole, ln])
                    filler = ln.buffer(JOIN_M / 85000)
                    cover = filler if cover is None else cover.union(filler)
                    own = Corridors(lines, [], quiet=True)
                    filled.append(f"{name}: {na} -> {nb} ({km_along(path):.0f} km of road)")
                else:
                    unfilled.append(f"{name}: {na} -> {nb} ({km(a_, b_):.0f} km apart)")
        geom = None
        if lines:
            clipped = unary_union(lines).intersection(co)
            parts = [g for g in getattr(clipped, "geoms", [clipped]) if g.geom_type == "LineString" and not g.is_empty]
            if parts:
                geom = parts[0] if len(parts) == 1 else MultiLineString(parts)
        out_geom = rnd(geom) if geom is not None else None
        if out_geom and out_geom["coordinates"]:
            routes_out.append({"type": "Feature", "properties": props, "geometry": out_geom})
            agencies[props["agency"]]["routes"] += 1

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
    print(f"gaps between stops filled: {len(set(filled))}")
    for u in sorted(set(filled)):
        print("  " + u)
    print(f"gaps between stops left unfilled: {len(set(unfilled))}")
    for u in sorted(set(unfilled)):
        print("  " + u)


if __name__ == "__main__":
    main()
