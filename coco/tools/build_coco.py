"""Locate Colorado Connector stations on the OSM rail network and route the alignment.

usage: python -I build_coco.py <osm_dir> <out_dir>
"""
import heapq, json, math, sys
from pathlib import Path

osm, out = Path(sys.argv[1]), Path(sys.argv[2])
R = 6371000.0


def dist(a, b):  # (lat, lon) haversine metres
    p1, p2 = math.radians(a[0]), math.radians(b[0])
    dp, dl = p2 - p1, math.radians(b[1] - a[1])
    return 2 * R * math.asin(math.sqrt(math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2))


def xy(p, ref):  # local planar metres around ref
    return ((p[1] - ref[1]) * math.cos(math.radians(ref[0])) * 111320, (p[0] - ref[0]) * 110540)


def ll(v, ref):
    return (ref[0] + v[1] / 110540, ref[1] + v[0] / (111320 * math.cos(math.radians(ref[0]))))


# ---------------------------------------------------------------- rail graph
els = json.load(open(osm / "rail.json", encoding="utf-8"))["elements"]
nodes = {e["id"]: (e["lat"], e["lon"]) for e in els if e["type"] == "node"}
ways = [e for e in els if e["type"] == "way"]
adj = {}
segs = []  # (a_id, b_id) for snapping
main_segs = []  # segments of main lines only, for waypoints that must sit on the main line
for w in ways:
    t = w.get("tags", {})
    if t.get("usage") == "tourism" or t.get("railway:preserved") == "yes":
        continue
    k = {"main": 1.0, "branch": 1.05}.get(t.get("usage"), 1.25)
    if t.get("service") == "crossover":
        k = 1.0
    ns = w["nodes"]
    for a, b in zip(ns, ns[1:]):
        d = dist(nodes[a], nodes[b]) * k
        adj.setdefault(a, []).append((b, d))
        adj.setdefault(b, []).append((a, d))
        segs.append((a, b))
        if t.get("usage") == "main":
            main_segs.append((a, b))


def snap(p, pool=None):
    """Nearest point on the rail network (or on `pool`'s segments): (point, nearest node id)."""
    best = None
    for a, b in pool or segs:
        A, B = nodes[a], nodes[b]
        if abs(A[0] - p[0]) > 0.03 or abs(A[1] - p[1]) > 0.03:
            continue
        ax, ay = xy(A, p); bx, by = xy(B, p)
        dx, dy = bx - ax, by - ay
        L = dx * dx + dy * dy
        t = 0 if L == 0 else max(0, min(1, -(ax * dx + ay * dy) / L))
        qx, qy = ax + t * dx, ay + t * dy
        d = math.hypot(qx, qy)
        if best is None or d < best[0]:
            best = (d, ll((qx, qy), p), a if t < 0.5 else b)
    return best[1], best[2], best[0]


def route(s, t):
    D, prev, pq = {s: 0}, {}, [(0, s)]
    while pq:
        d, u = heapq.heappop(pq)
        if u == t:
            break
        if d > D[u]:
            continue
        for v, w in adj.get(u, []):
            nd = d + w
            if nd < D.get(v, 1e18):
                D[v], prev[v] = nd, u
                heapq.heappush(pq, (nd, v))
    path = [t]
    while path[-1] != s:
        path.append(prev[path[-1]])
    return path[::-1]


# ---------------------------------------------------------------- streets
pl = json.load(open(osm / "places.json", encoding="utf-8"))["elements"]
streets = {}
for e in pl:
    if e["type"] == "way" and "highway" in e.get("tags", {}):
        streets.setdefault(e["tags"]["name"], []).append([(g["lat"], g["lon"]) for g in e["geometry"]])


def crossings(names, near, radius=2500):
    """Points where any rail segment crosses a street with one of these names, near `near`."""
    hits = []
    lines = [ln for n in names for ln in streets.get(n, [])]
    for a, b in segs:
        A, B = nodes[a], nodes[b]
        if dist(A, near) > radius:
            continue
        a1, a2 = xy(A, near), xy(B, near)
        for ln in lines:
            for P, Q in zip(ln, ln[1:]):
                if dist(P, near) > radius + 500:
                    continue
                b1, b2 = xy(P, near), xy(Q, near)
                r = (a2[0] - a1[0], a2[1] - a1[1]); s = (b2[0] - b1[0], b2[1] - b1[1])
                den = r[0] * s[1] - r[1] * s[0]
                if abs(den) < 1e-9:
                    continue
                qp = (b1[0] - a1[0], b1[1] - a1[1])
                t = (qp[0] * s[1] - qp[1] * s[0]) / den
                u = (qp[0] * r[1] - qp[1] * r[0]) / den
                if 0 <= t <= 1 and 0 <= u <= 1:
                    hits.append(ll((a1[0] + t * r[0], a1[1] + t * r[1]), near))
    hits.sort(key=lambda h: dist(h, near))
    return hits


def nearest_on(names, p):
    best = None
    for n in names:
        for ln in streets.get(n, []):
            for q in ln:
                if best is None or dist(q, p) < dist(best, p):
                    best = q
    return best


def mid(a, b):
    return ((a[0] + b[0]) / 2, (a[1] + b[1]) / 2)


def first(hits, label):
    if not hits:
        raise SystemExit(f"no rail crossing found for {label}")
    return hits[0]


# ---------------------------------------------------------------- station anchors
# Each anchor comes from the street cues on the station's page and map image.
# shift: metres to slide along the track afterwards (+ = north / toward Fort Collins).
S = []
def add(sid, name, city, anchor, how, shift=0, status="proposed"):
    S.append(dict(id=sid, name=name, city=city, anchor=anchor, how=how, shift=shift, status=status))

drake = first(crossings(["West Drake Road", "East Drake Road"], (40.552, -105.078)), "Drake")
add("fort-collins", "Fort Collins", "Fort Collins", drake,
    "BNSF / Mason Corridor at Drake Rd; platform drawn just north of Drake, by the Drake MAX station", shift=200)
l7 = first(crossings(["West 7th Street", "East 7th Street"], (40.395, -105.077)), "Loveland 7th")
l8 = nearest_on(["West 8th Street", "East 8th Street"], l7)
add("loveland", "Loveland", "Loveland", mid(l7, l8), "Railroad Ave between 7th and 8th Streets")
lc = first(crossings(["Coffman Street"], (40.160, -105.101)), "Coffman")
lm = first(crossings(["Main Street"], (40.160, -105.101)), "Main")
add("longmont", "Longmont", "Longmont", mid(lc, lm), "1st & Main: between Coffman St and Main St at 1st Ave")
add("boulder", "Boulder Junction", "Boulder", (40.0239736, -105.2507018),
    "Boulder Junction at Depot Square, between Pearl Pkwy and Valmont Rd")
ls = nearest_on(["South Street"], (39.9755, -105.1300))
lsh = nearest_on(["Short Street"], (39.9770, -105.1305))
add("louisville", "Louisville", "Louisville", mid(ls, lsh), "BNSF between South St and Short St, east of Front St (DELO)")
b116 = (39.9070, -105.0790)  # 116th Ave bridges the BNSF here (gap in the street ways), by Wadsworth
add("broomfield", "Broomfield (116th Ave)", "Broomfield", b116,
    "W 116th Ave at the BNSF; platform drawn just south of 116th", shift=-120)
h88 = (39.8560, -105.0625)  # W 88th Ave & Harlan St line (Harlan is unmapped this far north)
add("westminster", "Westminster", "Westminster", h88, "W 88th Ave & Harlan St, south edge of Downtown Westminster")
add("denver", "Denver Union Station", "Denver", (39.75363, -105.0007481), "Denver Union Station commuter rail platforms")
add("littleton", "Littleton (Mineral)", "Littleton", (39.5801859, -105.0249845),
    "Integrated with RTD D Line Littleton-Mineral station at Santa Fe Dr & Mineral Ave")
add("sterling-ranch", "Sterling Ranch", "Douglas County",
    first(crossings(["West Titan Road", "Titan Road"], (39.495, -105.045), 5000), "Titan Rd"),
    "US-85 (Santa Fe Dr) & Titan Rd; exact platform still under study")
add("colorado-springs", "Colorado Springs", "Colorado Springs", (38.8295071, -104.8296242),
    "East side of the mainline, just south of the U.S. Olympic & Paralympic Museum", shift=-150)
add("pueblo", "Pueblo", "Pueblo", (38.2628553, -104.61714825), "Pueblo Union Depot / historic Baggage Depot")
add("trinidad", "Trinidad", "Trinidad", (37.1723138, -104.5084575),
    "Existing Amtrak Southwest Chief platform off Commercial St", status="future")

# Special-event stations (stations page corridor map, marked with an asterisk). Pending
# host-railroad coordination, so they are placed on the routed line rather than used as
# routing waypoints. The exception is `via`: the leg into that station routes through the
# anchor's nearest main-line track, so the line passes the platform (main lines only, so
# Burnham Yard's own spur tracks can't pull the route in).
EVENT = []
EVENT.append(dict(id="broncos-stadium", name="Broncos Stadium", city="Denver",
                  anchor=(39.7281, -105.0110), shift=0, status="event", via="littleton",
                  how="West edge of Burnham Yard on the BNSF/UP main line along I-25, near W 7th Ave "
                      "& Umatilla St (Broncos' Burnham Yard site plan, Aug 2026)"))
EVENT.append(dict(id="south-broadway", name="South Broadway", city="Denver",
                  anchor=(39.70172, -104.99021), shift=0, status="event",
                  how="I-25 & S. Broadway, by the RTD station, for Denver Summit FC"))

# ---------------------------------------------------------------- route + place
for s in S:
    s["snap"], s["node"], s["off"] = snap(s["anchor"])
VIA = {}  # station id -> rail nodes the leg into it must pass
for e in EVENT:
    if e.get("via"):
        VIA.setdefault(e["via"], []).append(snap(e["anchor"], main_segs)[1])

def walk_north(n, metres):
    """Follow the track north from node n (the line's end runs past the terminal platform)."""
    seen, done = {n}, 0.0
    while done < metres:
        nxt = [v for v, _ in adj.get(n, []) if v not in seen]
        if not nxt:
            break
        v = max(nxt, key=lambda v: nodes[v][0])
        done += dist(nodes[n], nodes[v]); seen.add(v); n = v
    return n


line = []  # [(lat, lon)], with segment index ranges per leg
legs = []
tail = dict(id="north-tail", node=walk_north(S[0]["node"], 450), status="proposed")
for a, b in zip([tail] + S, S):
    if a is tail:
        pts = [nodes[n] for n in route(a["node"], b["node"])]
        line.extend(pts)
        continue
    stops = [a["node"], *VIA.get(b["id"], []), b["node"]]
    p = [stops[0]]
    for u, v in zip(stops, stops[1:]):
        p += route(u, v)[1:]
    pts = [nodes[n] for n in p]
    start = len(line)
    line.extend(pts if not line else pts[1:])
    legs.append((a["id"], b["id"], start, len(line) - 1, b["status"]))

cum = [0.0]
for P, Q in zip(line, line[1:]):
    cum.append(cum[-1] + dist(P, Q))


def project(p):
    best = None
    for i, (A, B) in enumerate(zip(line, line[1:])):
        if abs(A[0] - p[0]) > 0.02 or abs(A[1] - p[1]) > 0.02:
            continue
        ax, ay = xy(A, p); bx, by = xy(B, p)
        dx, dy = bx - ax, by - ay
        L = dx * dx + dy * dy
        t = 0 if L == 0 else max(0, min(1, -(ax * dx + ay * dy) / L))
        d = math.hypot(ax + t * dx, ay + t * dy)
        if best is None or d < best[0]:
            best = (d, cum[i] + t * (cum[i + 1] - cum[i]))
    return best


def at(m):
    for i in range(len(cum) - 1):
        if cum[i] <= m <= cum[i + 1]:
            t = 0 if cum[i + 1] == cum[i] else (m - cum[i]) / (cum[i + 1] - cum[i])
            A, B = line[i], line[i + 1]
            return (A[0] + t * (B[0] - A[0]), A[1] + t * (B[1] - A[1]))
    return line[-1]


for s in S + EVENT:
    d, m = project(s["anchor"])
    s["m"] = m - s["shift"]  # line runs north -> south, so "north" is smaller m
    s["pt"] = at(s["m"])
    s["from_anchor_m"] = round(d)

# ---------------------------------------------------------------- write
out.mkdir(parents=True, exist_ok=True)
S = sorted(S + EVENT, key=lambda s: s["m"])
feats = [{
    "type": "Feature",
    "properties": {"id": s["id"], "name": s["name"], "city": s["city"], "status": s["status"],
                   "location": s["how"], "order": i + 1,
                   "mile": round(s["m"] / 1609.344, 1)},
    "geometry": {"type": "Point", "coordinates": [round(s["pt"][1], 6), round(s["pt"][0], 6)]},
} for i, s in enumerate(S)]
json.dump({"type": "FeatureCollection", "features": feats}, open(out / "stations.geojson", "w"), indent=1)

lf = []
for status in ("proposed", "future"):
    coords = []
    for a, b, i, j, st in legs:
        if st != status:
            continue
        seg = [[round(p[1], 6), round(p[0], 6)] for p in line[i:j + 1]]
        coords.extend(seg if not coords else seg[1:])
    if coords:
        lf.append({"type": "Feature", "properties": {"status": status},
                   "geometry": {"type": "LineString", "coordinates": coords}})
json.dump({"type": "FeatureCollection", "features": lf}, open(out / "alignment.geojson", "w"))

print(f"{'station':24} {'lat':>10} {'lon':>11}  mile  anchor->track(m)")
for s in S:
    print(f"{s['name']:24} {s['pt'][0]:10.6f} {s['pt'][1]:11.6f} {s['m']/1609.344:5.1f}  {s['from_anchor_m']}")
for a, b, i, j, st in legs:
    print(f"  {a} -> {b}: {(cum[j]-cum[i])/1609.344:.1f} mi ({st})")
