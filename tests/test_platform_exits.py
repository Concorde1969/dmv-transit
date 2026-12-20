"""Which Metro car to ride in (platform_exits.py), from platform diagrams loaded by the
station_exits source. A made-up miniature of the diagram data: a Red Line with Shady
Grove (end of the line), Dupont Circle (side platforms, two exits) and Metro Center's
upper level, and the Blue Line on Metro Center's lower level."""

from __future__ import annotations

import json
from types import SimpleNamespace

from transit_mcp import platform_exits as px
from transit_mcp.agencies.models import SourceConfig
from transit_mcp.ingest.sources.station_exits import StationExitsSource, match_codes, parse
from transit_mcp.planning.describe import brief_option

STATIONS = """nameStd,nameAlt,subtitile,hasRD,hasGR,hasYL,hasBL,hasOR,hasSV,platformType,WBDir,EBDir,compassN
Shady Grove,,,TRUE,,,,,,Terminus WB,Shady Grove,Shady Grove,nw
Dupont Circle,,,TRUE,,,,,,Side,Shady Grove,Glenmont,nw
Metro Center (Upper Level),,,TRUE,,,,,,Side,Shady Grove,Glenmont,n
Metro Center (Lower Level),,,,,,TRUE,,,Island,Franconia-Springfield,Largo,w
Downtown Largo,Largo,,,,,TRUE,,,Terminus EB,Largo,Largo,ne
"""
EGRESSES = """nameStd,icon,y,x,dir,zDir,pref,x2,exitLabel,group
Shady Grove,stair,1,14,ne,u,,,,
Shady Grove,esc,3,40,ne,u,,,,
Shady Grove,el,2,30,,,,,,
Dupont Circle,el,2,5,,,,,,1
Dupont Circle,esc,2,21,nw,u,,,1,1
Dupont Circle,esc,2,52,ne,u,,,2,
Dupont Circle,el,1,5,,,,,,2
Dupont Circle,esc,1,21,nw,u,,,1,2
Dupont Circle,esc,1,52,ne,u,,,2,
Metro Center (Lower Level),stair,2,7.5,ne,u,,,3,1
Metro Center (Lower Level),esc,2,23,nw,u,,,1,1
Metro Center (Lower Level),esc,2,33,ne,u,,,2,2
Metro Center (Lower Level),el,2,42,,,,,4,2
Metro Center (Upper Level),esc,2,20,nw,u,,,1,
Metro Center (Upper Level),esc,1,20,nw,u,,,1,
Downtown Largo,esc,2,10,ne,u,TRUE,,,
"""
EXITS = """nameStd,exitLabel,description
Dupont Circle,1,Q St
Dupont Circle,2,Dupont Circle
Metro Center (Lower Level),1,"RD Trains to Shady Grove, 11th & G"
Metro Center (Lower Level),2,"RD Trains to Glenmont, 11th & G"
Metro Center (Lower Level),3,12th & G
Metro Center (Lower Level),4,Elevator to Platform Only
Metro Center (Upper Level),1,13th & G
"""
DOORS = "Car,x\n" + "\n".join(f"{c},{x}" for c in range(1, 9)
                               for x in (9 * c - 6.75, 9 * c - 4, 9 * c - 1.25))
FILES = {"Stations.csv": STATIONS, "Egresses.csv": EGRESSES, "Exits.csv": EXITS,
         "Doors.csv": DOORS}

WMATA = [("A15", "Shady Grove", ["RD"], 39.1199, -77.1646),
         ("A03", "Dupont Circle", ["RD"], 38.9096, -77.0434),
         ("A01", "Metro Center", ["RD"], 38.8983, -77.0281),
         ("B11", "Glenmont", ["RD"], 39.0617, -77.0535),
         ("C01", "Metro Center", ["BL"], 38.8983, -77.0281),
         ("J03", "Franconia-Springfield", ["BL"], 38.7665, -77.1679),
         ("G05", "Downtown Largo", ["BL"], 38.9007, -76.8446)]
LINE = {"RD": ["A15", "A03", "A01", "B11"], "BL": ["J03", "C01", "G05"]}


def _db(tmp_db):
    db = tmp_db
    for code, name, lines, lat, lon in WMATA:
        together = ["C01"] if code == "A01" else ["A01"] if code == "C01" else []
        db.conn.execute("INSERT INTO stations (code, name, lat, lon, line_codes, together_codes, "
                        "retrieved_at) VALUES (?, ?, ?, ?, ?, ?, '2026-12-14')",
                        (code, name, lat, lon, json.dumps(lines), json.dumps(together)))
    for line, codes in LINE.items():
        for seq, code in enumerate(codes):
            db.conn.execute("INSERT INTO rail_line_stops (line_code, seq, station_code) "
                            "VALUES (?, ?, ?)", (line, seq, code))
    db.conn.execute("INSERT INTO gtfs_feeds (feed_id, agency_name, mode, status) "
                    "VALUES ('wmata', 'WMATA', 'rail', 'loaded')")
    stops = [("STN_A03", "Dupont Circle", 38.9096, -77.0434, 1, None, None),
             ("PF_A03_1", "Dupont Circle, Track 1", 38.9096, -77.0434, 0, "STN_A03", None),
             ("PF_A03_2", "Dupont Circle, Track 2", 38.9096, -77.0434, 0, "STN_A03", None),
             ("ENT_A03_N", "Dupont Circle - Connecticut Ave. & Q St. NW", 38.9110, -77.0437,
              2, "STN_A03", 1),
             ("ENT_A03_S", "Dupont Circle - Connecticut Ave. & 19th St. NW", 38.9088, -77.0433,
              2, "STN_A03", 2)]
    for sid, name, lat, lon, kind, parent, wheel in stops:
        db.conn.execute("INSERT INTO gtfs_stops (feed_id, stop_id, name, lat, lon, "
                        "location_type, parent_station, wheelchair_boarding) "
                        "VALUES ('wmata', ?, ?, ?, ?, ?, ?, ?)",
                        (sid, name, lat, lon, kind, parent, wheel))
    db.conn.commit()
    http = SimpleNamespace(get=lambda url, conditional=True: SimpleNamespace(
        text=FILES[url.rsplit("/", 1)[1]]))
    stats = StationExitsSource().run(SimpleNamespace(db=db, api_http=http), None,
                                     SourceConfig(type="station_exits"))
    assert stats["platforms"] == 5 and stats["unmatched"] == []
    return db


def _ride(board, alight, headsign):
    return {"mode": "ride", "agency": "wmata", "headsign": headsign,
            "board": {"stop_id": f"PF_{board}_1", "name": board},
            "alight": {"stop_id": f"PF_{alight}_1", "name": alight}}


def test_names_match_station_codes():
    stations = [{"code": "C07", "name": "Pentagon", "lines": ["BL", "YL"]},
                {"code": "C08", "name": "Pentagon City", "lines": ["BL", "YL"]},
                {"code": "G03", "name": "Addison Road-Seat Pleasant", "lines": ["BL", "SV"]}]
    rows = [{"nameStd": "Pentagon", "hasBL": "TRUE"}, {"nameStd": "Pentagon City", "hasYL": "TRUE"},
            {"nameStd": "Addison Road", "nameAlt": "Addison Rd", "hasSV": "TRUE"}]
    assert match_codes(stations, rows) == {"Pentagon": "C07", "Pentagon City": "C08",
                                           "Addison Road": "G03"}


def test_parse_sides_and_labels():
    stations = [{"code": c, "name": n, "lines": ls} for c, n, ls, *_ in WMATA]
    data = parse(FILES, stations)
    dupont = [e for e in data["egresses"] if e["code"] == "A03"]
    # Side platform: y 2 is the westbound (Shady Grove) side, y 1 eastbound.
    assert {e["side"] for e in dupont} == {"wb", "eb"}
    # The elevator shares its group's landing, so it goes where the Q St escalator goes.
    assert [e["label"] for e in dupont if e["icon"] == "el"] == ["Q St", "Q St"]
    lower = {e["x"]: e["label"] for e in data["egresses"] if e["code"] == "C01"}
    assert lower[23.0].startswith("RD Trains to Shady Grove") and lower[42.0].startswith("Elev")
    assert len(data["doors"]) == 24


def test_car_numbering_flips_with_direction():
    doors = [(c, 9 * c - 4.0) for c in range(1, 9)]
    lay = {"platform_type": "Side"}
    assert px.car_at(doors, 21, px.flipped(lay, "wb")) == 3     # 1st car at the left
    assert px.car_at(doors, 21, px.flipped(lay, "eb")) == 6     # mirrored
    assert px.flipped({"platform_type": "Terminus EB"}, "wb") is True
    assert px.flipped({"platform_type": "Terminus WB"}, "eb") is False


def test_clean_label():
    assert px.clean_label("RD Trains to Shady Grove, Exits A, B", "exit") == "Exits A and B"
    assert px.clean_label("All GR/YL Trains, Exits A, C, D, Elevator to Platform Only",
                          "exit") == "Exits A, C and D"
    assert px.clean_label("RD Trains to Glenmont, 11th & G", "transfer") == \
        "Red Line trains to Glenmont"
    assert px.clean_label("All BL/OR/SV Trains, Exit B", "transfer") == \
        "Blue, Orange and Silver Line trains"
    assert px.clean_label("Opposite Platform", "exit") is None


def test_ride_to_dupont_gets_the_q_st_car(tmp_db):
    db = _db(tmp_db)
    # Toward Shady Grove (the diagram's top track): 1st car at the left, Q St at x 21.
    legs = [_ride("A01", "A03", "Shady Grove"), {"mode": "walk"}]
    px.annotate(db, legs, (38.9115, -77.0438))        # just north of the Q St entrance
    car = legs[0]["car"]
    assert car["car"] == 3 and car["kind"] == "escalator" and car["to"] == "Q St"
    assert car["elevator_car"] == 1
    assert car["entrance"].startswith("ENT_")
    assert car["text"] == ("Ride in the 3rd car from the front. It stops by the escalator "
                           "to Q St. The elevator is by the front car.")
    # Toward Glenmont: other platform, train runs the other way; heading south this time.
    legs = [_ride("A15", "A03", "Glenmont"), {"mode": "walk"}]
    px.annotate(db, legs, (38.9070, -77.0430))
    assert legs[0]["car"]["car"] == 3 and legs[0]["car"]["to"] == "Dupont Circle"


def test_change_lines_at_metro_center(tmp_db):
    db = _db(tmp_db)
    blue = {**_ride("J03", "C01", "Largo"), "alight": {"stop_id": "PF_C01_C"}}
    red = {**_ride("A01", "A15", "Shady Grove")}
    legs = [blue, {"mode": "walk", "transfer": True}, red, {"mode": "walk"}]
    px.annotate(db, legs, (39.12, -77.16))
    car = legs[0]["car"]
    # Toward Largo (bottom track, 1st car at the right): x 23 is the 6th car.
    assert car["purpose"] == "transfer" and car["car"] == 6
    assert car["to"] == "Red Line trains to Shady Grove" and car["elevator_car"] == 4
    # The Red Line ride ends at Shady Grove: every train arrives the same way.
    assert legs[2]["car"]["car"] == 5 and legs[2]["car"]["kind"] == "escalator"

    # The 3D guide's hooks: the exit's diagram position, and the track at each end.
    assert car["x"] == 23 and legs[0]["platforms"]["alight"] == {"code": "C01", "side": "eb"}
    assert legs[2]["platforms"]["board"]["code"] == "A01"


def test_no_advice_without_diagrams_or_for_buses(tmp_db):
    legs = [_ride("A01", "A03", "Shady Grove"),
            {"mode": "ride", "board": {"stop_id": "1001"}, "alight": {"stop_id": "1002"}}]
    px.annotate(tmp_db, legs, None)                  # no platform data loaded
    assert "car" not in legs[0] and "car" not in legs[1]


def test_trip_words_and_station_guide(tmp_db):
    db = _db(tmp_db)
    legs = [{"mode": "walk", "duration_s": 60},
            {**_ride("A01", "A03", "Shady Grove"), "agency_name": "WMATA",
             "route_short_name": "RD", "route_long_name": "Red", "route_id": "RED",
             "stops": 1, "live": False},
            {"mode": "walk", "duration_s": 120}]
    for leg in legs[1:2]:
        leg["board"]["expected"] = leg["alight"]["expected"] = 1_800_000_000
    px.annotate(db, legs, (38.9115, -77.0438))
    from zoneinfo import ZoneInfo

    opt = {"legs": legs, "leave_at": 1_800_000_000, "arrive_at": 1_800_000_600,
           "duration_s": 600, "transfers": 0, "wait_s": 0, "walk_s": 180, "live": False,
           "fare_estimate": 2.25}
    step = brief_option(opt, ZoneInfo("America/New_York"))["steps"][1]
    assert "where to ride: Ride in the 3rd car from the front" in step and "u/eable2" in step

    guide = px.platform_guide(db, "Dupont Circle")
    toward = {t["trains"]: t["by_car"] for t in guide["levels"][0]["tracks"]}
    assert {"car": 3, "kind": "escalator", "to": "Q St"} in toward["trains toward Shady Grove"]
    assert {"car": 6, "kind": "escalator", "to": "Q St"} in toward["trains toward Glenmont"]
    assert [e["elevator"] for e in guide["street_entrances"]] == [True, False]
    only = px.platform_guide(db, "Metro Center", toward="Glenmont")
    assert [lv["level"] for lv in only["levels"]] == ["Metro Center (Upper Level)"]


def test_reagan_nationals_headings_are_swapped():
    # Its diagram has Franconia-Springfield trains on the left-running track, which runs
    # north there; the ingest puts them on the other track.
    files = dict(FILES, **{"Stations.csv": STATIONS + "Washington National Airport,,,,,TRUE,TRUE,,,"
                           "Gap Island,Franconia-Springfield/Huntington,Greenbelt/Largo,w\n"})
    stations = [{"code": c, "name": n, "lines": ls} for c, n, ls, *_ in WMATA]
    stations.append({"code": "C10", "name": "Ronald Reagan Washington National Airport",
                     "lines": ["BL", "YL"]})
    files["Stations.csv"] = files["Stations.csv"].replace(
        "Washington National Airport,,", "Washington National Airport,Ronald Reagan Washington National Airport,", 1)
    lay = next(x for x in parse(files, stations)["layouts"] if x["code"] == "C10")
    assert lay["wb_dir"] == "Greenbelt/Largo" and lay["eb_dir"] == "Franconia-Springfield/Huntington"
    dupont = next(x for x in parse(FILES, stations)["layouts"] if x["code"] == "A03")
    assert dupont["wb_dir"] == "Shady Grove"


def test_dulles_escalator_follows_gtfs():
    # The diagram has Dulles's escalator at 51; WMATA's GTFS (and the 3D model) at about 35.
    files = dict(FILES, **{
        "Stations.csv": STATIONS + "Washington Dulles International Airport,Dulles International Airport,,,,,,,TRUE,"
                        "Island,Ashburn,Largo/New Carrollton,n\n",
        "Egresses.csv": FILES["Egresses.csv"] + "Washington Dulles International Airport,esc,2,51,ne,d,TRUE,,,\n"
                        "Washington Dulles International Airport,el,2,26,,,,26,,\n"})
    stations = [{"code": c, "name": n, "lines": ls} for c, n, ls, *_ in WMATA]
    stations.append({"code": "N10", "name": "Washington Dulles International Airport", "lines": ["SV"]})
    xs = {(e["icon"], e["x"]) for e in parse(files, stations)["egresses"] if e["code"] == "N10"}
    assert xs == {("esc", 35.0), ("el", 26.0)}


def test_car_advice_by_airline(tmp_db):
    db = _db(tmp_db)
    leg = _ride("A01", "A03", "Shady Grove")
    exits = [{"who": "Airline A", "entrance": "ENT_A03_N", "default": False, "text": "north"},
             {"who": "Everyone else", "entrance": "ENT_A03_S", "default": True, "text": "south"}]
    legs = [leg, {"mode": "walk", "airport": {"exits": exits}}]
    px.annotate(db, legs, None)
    ch = leg.get("car_choices")
    assert ch and [c["who"] for c in ch] == ["Airline A", "Everyone else"]
    assert leg["car"] is ch[1]["car"]
    assert [c["car"]["entrance"] for c in ch] == ["ENT_A03_N", "ENT_A03_S"]
    from transit_mcp.planning.describe import _car_words
    words = _car_words(leg)
    assert "Airline A: Ride in" in words and "Everyone else: Ride in" in words
