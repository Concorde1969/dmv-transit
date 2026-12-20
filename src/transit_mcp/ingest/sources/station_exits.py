"""``type = "station_exits"`` — where the escalators, stairs and elevators are on each
Metro platform, relative to a parked 8-car train, so the planner can say which car to
ride in. From u/eable2's DCMetroStationExits data (not a WMATA product)::

    [[sources]]
    type = "station_exits"
    base_url = "https://raw.githubusercontent.com/eable2/DCMetroStationExits/main"

Each diagram is one platform level ("Metro Center (Upper Level)"); it is stored under
that level's WMATA station code, matched by name and the lines it serves. Street
entrances are not in this data: they come from WMATA's GTFS (location_type 2).
"""

from __future__ import annotations

import csv
import io
import json
import re
from datetime import datetime

from pydantic import BaseModel, ConfigDict

from transit_mcp.agencies.models import AgencyConfig, SourceConfig
from transit_mcp.ingest.sources import register_source
from transit_mcp.ingest.sources.base import IngestContext
from transit_mcp.platform_exits import norm

FILES = ("Stations.csv", "Egresses.csv", "Exits.csv", "Doors.csv")
LINE_COLUMNS = {"hasRD": "RD", "hasGR": "GR", "hasYL": "YL", "hasBL": "BL",
                "hasOR": "OR", "hasSV": "SV"}
PLATFORM_TYPES = {"Island", "Side", "Gap Island", "Terminus WB", "Terminus EB"}
ICONS = {"esc", "stair", "el", "exit"}
# Diagrams whose direction headings are on the wrong tracks. Reagan National: its exit
# labels (Terminal 1 and the A gates at the right-hand end, the C/D/E gates at the left)
# and its north arrow put north on the left, and riders for the American Airlines gates
# use the north end; but the headings have Franconia-Springfield and Huntington trains
# running left, i.e. north. They run south (GTFS: toward Potomac Yard).
SWAP_DIRECTIONS = {"Washington National Airport"}
# Egresses drawn somewhere else than the diagram has them, by (diagram, icon, x) -> x. Dulles:
# WMATA's GTFS has the escalators' top (NODE_N10_MZ_ESC2_TP) near the middle of the
# platform, at about diagram 35, not at 51 over the entrances; the 3D model follows GTFS
# (user decision), so the car advice does too.
MOVE_EGRESSES = {("Washington Dulles International Airport", "esc", 51.0): 35.0}


class StationExitsOptions(BaseModel):
    model_config = ConfigDict(extra="forbid")
    base_url: str = "https://raw.githubusercontent.com/eable2/DCMetroStationExits/main"


def match_codes(stations: list[dict], rows: list[dict]) -> dict[str, str]:
    """Each diagram's WMATA station code: the station whose name is the diagram's (or
    starts with it, "Addison Road" -> "Addison Road-Seat Pleasant") among those serving
    its lines. An exact name wins ("Pentagon" is not "Pentagon City")."""
    out: dict[str, str] = {}
    for r in rows:
        lines = {code for col, code in LINE_COLUMNS.items() if r.get(col) == "TRUE"}
        names = {norm(r["nameStd"]), norm(r.get("nameAlt"))} - {""}
        serving = [s for s in stations if lines & set(s["lines"])]
        exact = [s for s in serving if norm(s["name"]) in names]
        loose = [s for s in serving
                 if any(norm(s["name"]).startswith(n + " ") or n.startswith(norm(s["name"]))
                        for n in names)]
        pick = exact if len(exact) == 1 else loose
        if len(pick) == 1:
            out[r["nameStd"]] = pick[0]["code"]
    return out


def parse(files: dict[str, str], stations: list[dict]) -> dict:
    """The diagrams as rows for platform_layouts / platform_egresses / platform_doors."""
    read = {k: list(csv.DictReader(io.StringIO(v.lstrip("﻿")))) for k, v in files.items()}
    codes = match_codes(stations, read["Stations.csv"])
    by_name: dict[str, str] = {}             # any spelling of a diagram name -> its code
    layouts = []
    for r in read["Stations.csv"]:
        code = codes.get(r["nameStd"])
        if not code or r["platformType"] not in PLATFORM_TYPES:
            continue
        by_name[norm(r["nameStd"])] = code
        swap = r["nameStd"] in SWAP_DIRECTIONS
        if r.get("nameAlt"):
            by_name.setdefault(norm(r["nameAlt"]), code)
        layouts.append({"code": code, "name": r["nameStd"], "name_alt": r.get("nameAlt") or None,
                        "platform_type": r["platformType"],
                        "wb_dir": r.get("EBDir" if swap else "WBDir") or None,
                        "eb_dir": r.get("WBDir" if swap else "EBDir") or None,
                        "compass_n": (r.get("compassN") or "").strip().lower() or None})

    def level_key(name: str) -> str:
        # Exits.csv spells some levels differently ("U St", "L’Enfant"): match by name,
        # keeping the level so "Metro Center (Upper Level)" stays apart from Lower.
        level = re.search(r"\((upper|lower) level\)", name.lower())
        return f"{norm(name)}|{level.group(1) if level else ''}"

    level_code = {level_key(r["nameStd"]): codes[r["nameStd"]]
                  for r in read["Stations.csv"] if r["nameStd"] in codes}
    for r in read["Stations.csv"]:
        if r.get("nameAlt") and r["nameStd"] in codes:
            level_code.setdefault(level_key(r["nameAlt"] + _level_suffix(r["nameStd"])),
                                  codes[r["nameStd"]])
    labels: dict[tuple[str, str], str] = {}
    for r in read["Exits.csv"]:
        code = level_code.get(level_key(r["nameStd"]))
        if code and r.get("description"):
            labels[(code, r["exitLabel"].strip())] = r["description"].strip()

    ptype = {lay["code"]: lay["platform_type"] for lay in layouts}
    egresses = []
    for r in read["Egresses.csv"]:
        code = codes.get(r["nameStd"])
        if not code or code not in ptype or r["icon"] not in ICONS:
            continue
        # Side platforms and gap islands: y 1 is the eastbound track's side, 2 westbound.
        side = "both"
        if ptype[code] in ("Side", "Gap Island"):
            side = {"1": "eb", "2": "wb"}.get((r.get("y") or "").strip(), "both")
        x = MOVE_EGRESSES.get((r["nameStd"], r["icon"], float(r["x"])), float(r["x"]))
        egresses.append({"code": code, "icon": r["icon"], "side": side, "x": x,
                         "x2": float(r["x2"]) if r.get("x2") else None,
                         "preferred": int((r.get("pref") or "").upper() == "TRUE"),
                         "label": labels.get((code, (r.get("exitLabel") or "").strip())),
                         "_group": (r.get("group") or "").strip()})
    # A label sits by one icon; a group is icons sharing one landing. An unlabelled icon
    # in a group goes where the nearest labelled stairs or escalator of its group go.
    for e in egresses:
        if e["label"] or not e["_group"]:
            continue
        mates = [m for m in egresses if m["code"] == e["code"] and m["_group"] == e["_group"]
                 and m["label"] and m["side"] in (e["side"], "both")]
        mates = [m for m in mates if m["icon"] != "el"] or mates
        if mates:
            e["_label"] = min(mates, key=lambda m: abs(m["x"] - e["x"]))["label"]
    for e in egresses:
        e["label"] = e["label"] or e.pop("_label", None)
        e.pop("_label", None)
        e.pop("_group")
    doors = [{"car": int(r["Car"]), "x": float(r["x"])} for r in read["Doors.csv"]]
    return {"layouts": layouts, "egresses": egresses, "doors": doors,
            "unmatched": sorted({r["nameStd"] for r in read["Stations.csv"]} - set(codes))}


def _level_suffix(name: str) -> str:
    m = re.search(r"\s*\((upper|lower) level\)", name, re.I)
    return m.group(0) if m else ""


@register_source
class StationExitsSource:
    type = "station_exits"
    scope = "api"
    updates_network = False

    def run(self, ctx: IngestContext, agency: AgencyConfig, source: SourceConfig) -> dict:
        opts = StationExitsOptions(**source.options())
        db = ctx.db
        stations = [{"code": r["code"], "name": r["name"],
                     "lines": json.loads(r["line_codes"] or "[]")}
                    for r in db.conn.execute("SELECT code, name, line_codes FROM stations")]
        if not stations:
            return {"status": "pending", "hint": "station exits need the WMATA stations "
                    "first (run the wmata_api source)"}
        files = {}
        for name in FILES:
            resp = ctx.api_http.get(f"{opts.base_url.rstrip('/')}/{name}", conditional=False)
            files[name] = resp.text
        data = parse(files, stations)
        # A bad download never replaces good data: most diagrams must have matched.
        total = len(data["layouts"]) + len(data["unmatched"])
        if (not data["egresses"] or len(data["layouts"]) < 0.9 * total
                or len(data["doors"]) < 8):
            raise ValueError(f"only {len(data['layouts'])} platform diagrams matched "
                             f"({', '.join(data['unmatched'][:5])}...)")
        now = datetime.now().isoformat(timespec="seconds")
        with db.conn:
            db.conn.execute("DELETE FROM platform_layouts")
            db.conn.execute("DELETE FROM platform_egresses")
            db.conn.execute("DELETE FROM platform_doors")
            db.conn.executemany(
                "INSERT INTO platform_layouts (code, name, name_alt, platform_type, wb_dir, "
                "eb_dir, compass_n, retrieved_at) VALUES (:code, :name, :name_alt, "
                ":platform_type, :wb_dir, :eb_dir, :compass_n, :now)",
                [{**lay, "now": now} for lay in data["layouts"]])
            db.conn.executemany(
                "INSERT INTO platform_egresses (code, icon, side, x, x2, preferred, label) "
                "VALUES (:code, :icon, :side, :x, :x2, :preferred, :label)", data["egresses"])
            db.conn.executemany("INSERT INTO platform_doors (car, x) VALUES (:car, :x)",
                                data["doors"])
            db.conn.execute(
                "INSERT INTO schema_meta (key, value) VALUES ('platform_exits_at', ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value", (now,))
        return {"platforms": len(data["layouts"]), "egresses": len(data["egresses"]),
                "unmatched": data["unmatched"]}
