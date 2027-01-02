"""JSON endpoints behind the map: address search, leave-now trip planning, live refresh.

    GET  /api/geocode?q=...          places matching a search (DMV region)
    GET  /api/reverse?lat=..&lon=..  a readable name for a point (e.g. "My location")
    POST /api/trip                   {"from": {lat, lon, label}, "to": {...}} -> options;
                                     with "depart_at" or "arrive_by" (epoch s) for a
                                     trip at another time
    POST /api/trip/chain             {"stops": [{lat, lon, label, stay_min}, ...] (start,
                                     stops along the way, destination), "depart_at" |
                                     "arrive_by"} -> a trip through each stop, leg by leg
                                     (planning/timed.py); "from_leg" + "start_at" plan
                                     the legs from one on again
    POST /api/trip/modes             the same, with "modes": ["bike", "bikeshare", "drive"]
                                     -> more options: bike, bikeshare, drive to transit
    POST /api/trip/live              {"rides": [{agency, stop_id, trip_id}]} -> live times
    POST /api/events                 what a visitor did on the page (for the chat log)

Geocoding and live departures run server-side, so API keys never reach the browser.
Each visitor has its own rate limits; Transitland calls are capped by the monthly
budget (``api_budget.py``).
"""

from __future__ import annotations

import json
import logging
import math
import queue
import threading
import time
import uuid
from datetime import datetime
from zoneinfo import ZoneInfo

import httpx
from fastapi import APIRouter, Request, Response
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, Field

from transit_mcp.agencies import load_agencies
from transit_mcp.api_budget import ApiBudget
from transit_mcp.bikeshare import Bikeshare
from transit_mcp.chat.analytics import nearest_stops, search_row
from transit_mcp.chat.guard import RateLimiter
from transit_mcp.chatlog import device_class
from transit_mcp.db.database import Database
from transit_mcp.geocode import (
    BudgetSpent,
    GeocodeError,
    Geocoder,
    PlaceSearch,
    in_region,
)
from transit_mcp.ingest.gtfs.clusters import haversine_m
from transit_mcp.ingest.http import HttpClient
from transit_mcp.ingest.transitland import _secret, atlas_file_for, feed_record
from transit_mcp.planning import board as boards
from transit_mcp.planning import parking, timed
from transit_mcp.planning.access import (
    MODES,
    Access,
    BikeRules,
    bike_only,
    plan_modes,
    prune,
)
from transit_mcp.planning.live import LivePlanner, LiveSettings, Point
from transit_mcp.planning.realtime import (
    CombinedRealtime,
    DirectTripUpdates,
    TransitlandRealtime,
)
from transit_mcp.walking import ATTRIBUTION, WalkRouter, walk_ends

log = logging.getLogger("transit_mcp.trip")
router = APIRouter()

PLEASE_WAIT = "You've searched several times very quickly. Please wait a moment and try again."


class Place(BaseModel):
    lat: float
    lon: float
    label: str = Field(default="", max_length=200)
    # my_location | suggestion | link | saved (a place in the visitor's account)
    source: str | None = Field(default=None, max_length=20)
    kind: str | None = Field(default=None, max_length=40)     # geocoder type of a suggestion


class TripRequestBody(BaseModel):
    from_: Place = Field(alias="from")
    to: Place
    # The page checking a trip already on screen again (it went stale or the rider moved):
    # planned the same way, but not counted as a new search in the log.
    refresh: bool = False
    # Leaving at, or arriving by, a time other than now (epoch seconds); at most one.
    depart_at: int | None = None
    arrive_by: int | None = None


class ChainStop(Place):
    stay_min: int | None = None       # minutes spent at a stop along the way


class ChainBody(BaseModel):
    """A trip with stops along the way: the start, 1-3 stops, the destination."""
    stops: list[ChainStop] = Field(min_length=3, max_length=timed.MAX_STOPS + 2)
    depart_at: int | None = None
    arrive_by: int | None = None
    # Planning the legs from ``from_leg`` on again, leaving at ``start_at`` (the rider
    # chose another way for the leg before, or is running late).
    from_leg: int = Field(default=0, ge=0)
    start_at: int | None = None
    refresh: bool = False


class Versus(BaseModel):
    arrive_at: int
    walk_s: int


class ModesBody(BaseModel):
    """Other ways to travel the rider turned on (planning/access.py): their own bike,
    Capital Bikeshare, driving to a park & ride lot. Asked for after the transit options
    are on screen (``against``: those options' arrival and walking, so the extra ones
    are only those worth a look)."""
    from_: Place = Field(alias="from")
    to: Place
    modes: list[str] = Field(max_length=3)
    against: list[Versus] = Field(default_factory=list, max_length=20)
    search_id: str | None = Field(default=None, max_length=24)

    def wanted(self) -> set[str]:
        return {m for m in self.modes if m in MODES}


class LiveRide(BaseModel):
    agency: str = Field(max_length=64)
    stop_id: str = Field(max_length=128)
    trip_id: str = Field(max_length=256)
    scheduled: int | None = None      # scheduled departure, epoch seconds


class LiveBody(BaseModel):
    rides: list[LiveRide] = Field(max_length=4)


class StopRef(BaseModel):
    agency: str = Field(max_length=64)
    stop_id: str = Field(max_length=128)


class Spot(BaseModel):
    lat: float
    lon: float


class WalkLeg(BaseModel):
    from_: Spot = Field(alias="from")
    to: Spot
    mode: str = Field(default="walk", pattern="^(walk|bike|drive)$")
    from_stop: StopRef | None = None     # leaving a station: use its best exit
    to_stop: StopRef | None = None       # going to a station: use its best entrance


class WalksBody(BaseModel):
    # Up to 8: a bikeshare trip with two rides has five walk/bike legs.
    walks: list[WalkLeg] = Field(max_length=8)


def agency_info(settings) -> dict[str, dict]:
    """slug -> display name, whether it has realtime, its Transitland feed, base fare."""
    out = {}
    for a in load_agencies(settings):
        src = (a.sources_of("gtfs") or [None])[0]
        opts = src.options() if src else {}
        out[a.slug] = {
            "name": a.profile.display_name or a.name,
            "has_realtime": bool(opts.get("transitland_rt_id")),
            "transitland_id": opts.get("transitland_id"),
            "transitland_rt_id": opts.get("transitland_rt_id"),
            "transitland_atlas": opts.get("transitland_atlas"),
            "url": opts.get("url"),
            "auth_env": opts.get("auth_env"),
            "base_fare": a.fares.base_fare,
            "mode": a.mode,
            "bikes": a.bikes.model_dump(),
        }
    return out


def build_realtime(settings, agencies: dict[str, dict],
                   http: httpx.Client | None = None) -> CombinedRealtime:
    """Live times: each agency's own TripUpdates feed (listed in Transitland's registry)
    where we can read it, Transitland's departures API otherwise."""
    http = http or httpx.Client(timeout=8.0)
    direct: dict[str, tuple[str, dict]] = {}
    budget = ApiBudget.transitland(None, settings, shared=True)
    registry = HttpClient(user_agent=settings.http_user_agent, timeout=20.0)
    try:
        records = {
            slug: feed_record(a["transitland_rt_id"], settings=settings, http=registry,
                              budget=budget, atlas_file=a.get("transitland_atlas")
                              or atlas_file_for(a.get("url")))
            for slug, a in agencies.items() if a.get("transitland_rt_id")}
    finally:
        registry.close()
    for slug, rec in records.items():
        a = agencies[slug]
        if not rec or not rec.realtime_trip_updates:
            continue
        headers = {}
        if rec.auth_type == "header" and rec.auth_param:
            secret = _secret(settings, a.get("auth_env"))
            if not secret:
                continue          # e.g. Swiftly-hosted feeds: use Transitland instead
            headers = {rec.auth_param: secret}
        elif rec.auth_type:
            continue
        direct[slug] = (rec.realtime_trip_updates, headers)
    return CombinedRealtime(
        DirectTripUpdates(direct, tz=settings.timezone, http=http),
        TransitlandRealtime(
            api_key=settings.transitland_api_key,
            budget=budget,
            feeds={s: a["transitland_id"] for s, a in agencies.items() if a["transitland_id"]},
            cache_s=settings.trip_live_cache_s, tz=settings.timezone, http=http))


class TripService:
    """Long-lived pieces shared by requests (caches, limiters, HTTP clients)."""

    def __init__(self, settings):
        self.settings = settings
        self.agencies = agency_info(settings)
        self.http = httpx.Client(timeout=8.0)
        self.geocoder = Geocoder.from_settings(settings, http=self.http)
        self.places = PlaceSearch.from_settings(settings, http=self.http)
        self.places_paused_until = 0.0   # after Places fails, use the geocoder a while
        self.trip_limiter = RateLimiter(settings.trip_rate_per_minute, settings.trip_rate_per_day)
        # The page re-checking a trip on screen (at most every 45 s): its own allowance, so
        # it never uses up the rider's searches (or is refused because of them).
        self.refresh_limiter = RateLimiter(4, 300)
        self.geo_limiter = RateLimiter(40, 1000)
        self.event_limiter = RateLimiter(60, 3000)
        self.realtime = build_realtime(settings, self.agencies, self.http)
        self.walks = WalkRouter.from_settings(settings, http=self.http)
        self.walk_limiter = RateLimiter(30, 600)
        self.modes_limiter = RateLimiter(settings.trip_rate_per_minute, settings.trip_rate_per_day)
        # Departure boards: the page refreshes an open board every 30 s.
        self.board_limiter = RateLimiter(20, 1500)
        self._boards: dict[str, tuple[float, dict]] = {}
        self.bikeshare = Bikeshare.from_settings(settings)
        self._lots: tuple[float, list[dict]] = (0.0, [])

    def close(self) -> None:
        self.http.close()

    def board(self, station_id: str) -> dict | None:
        """A Metrorail station's departure board, shared by everyone for 20 s."""
        hit = self._boards.get(station_id)
        if hit and time.monotonic() - hit[0] < 20:
            return hit[1]
        with Database(self.settings.db_path) as db:
            found = boards.board(db, station_id, realtime=self.realtime,
                                 agencies=self.agencies, tz=self.settings.timezone)
        if found is not None:
            if len(self._boards) > 300:
                self._boards.clear()
            self._boards[station_id] = (time.monotonic(), found)
        return found

    def lots(self, db: Database) -> list[dict]:
        """Metro's and the curated park & ride lots (kept for an hour)."""
        at, lots = self._lots
        if time.time() - at > 3600 or not lots:
            try:
                lots = parking.all_lots(db)
            except Exception:  # noqa: BLE001 - drive options just aren't offered
                log.exception("parking lots unavailable")
                lots = []
            self._lots = (time.time(), lots)
        return lots

    def plan_modes(self, origin: Point, destination: Point, modes: set[str]) -> dict:
        """Options by bike, bikeshare or car (with transit, or the whole way by bike)."""
        with Database(self.settings.db_path) as db:
            planner = LivePlanner(db, cfg=LiveSettings.from_settings(self.settings),
                                  realtime=self.realtime, agencies=self.agencies,
                                  tz=self.settings.timezone)
            access = Access(planner, self.settings, bikeshare=self.bikeshare,
                            lots=self.lots(db) if "drive" in modes else [],
                            rules=BikeRules(db, self.agencies, planner.tz, planner.today))
            options = bike_only(access, origin, destination, int(time.time()), modes)
            options += plan_modes(planner, access, origin, destination, modes)
        out = {"options": options, "modes": sorted(modes)}
        if "bikeshare" in modes:
            out["bikeshare"] = self.bikeshare.info()
        return out

    def _maker(self, db, planners: list):
        cfg = LiveSettings.from_settings(self.settings)

        def make(start: datetime, live: bool) -> LivePlanner:
            planner = LivePlanner(db, cfg=cfg, realtime=self.realtime if live else None,
                                  agencies=self.agencies, tz=self.settings.timezone,
                                  now=start)
            planners.append(planner)
            return planner
        return make

    def _finish(self, result: dict, origin: Point, dest: Point, start: int) -> None:
        add_walk_option(result, origin, dest, LiveSettings.from_settings(self.settings),
                        now=start)

    def _when(self, epoch: int | None) -> datetime | None:
        return datetime.fromtimestamp(epoch, ZoneInfo(self.settings.timezone)) if epoch else None

    def plan(self, origin: Point, destination: Point, *, depart_at: int | None = None,
             arrive_by: int | None = None) -> tuple[dict, dict]:
        """Trip options (with walking the whole way when that's short), plus the nearest
        stops at each end (for the search log)."""
        planners: list = []
        with Database(self.settings.db_path) as db:
            result = timed.leg(self._maker(db, planners), origin, destination,
                               now=datetime.now(ZoneInfo(self.settings.timezone)),
                               depart_at=self._when(depart_at),
                               arrive_by=self._when(arrive_by), finish=self._finish)
        ends = getattr(planners[0], "ends", {}) if planners else {}
        return result, {
            "origin": nearest_stops(origin, ends.get("origin", []), self.agencies),
            "destination": nearest_stops(destination, ends.get("destination", []),
                                         self.agencies)}

    def plan_chain(self, points: list[Point], stays: list[int], *,
                   depart_at: int | None = None, arrive_by: int | None = None,
                   from_leg: int = 0, start_at: int | None = None, progress=None) -> dict:
        """A trip through stops along the way (planning/timed.py)."""
        planners: list = []
        with Database(self.settings.db_path) as db:
            return timed.chain(self._maker(db, planners), points, stays,
                               now=datetime.now(ZoneInfo(self.settings.timezone)),
                               depart_at=self._when(depart_at),
                               arrive_by=self._when(arrive_by), finish=self._finish,
                               from_leg=from_leg, start_at=self._when(start_at),
                               progress=progress)


# Walking the whole way is offered when it takes this long or less, and listed first when
# it arrives no more than WALK_FIRST_S after the quickest bus or train.
WALK_ONLY_MAX_S = 20 * 60
WALK_FIRST_S = 3 * 60


def add_walk_option(result: dict, origin: Point, dest: Point, cfg: LiveSettings,
                    now: int | None = None) -> None:
    """A "just walk" option for a short trip: one walk leg, routed over real streets by
    the page (loadWalks) like any other walk. First when it's about as quick as riding."""
    meters = haversine_m(origin.lat, origin.lon, dest.lat, dest.lon)
    walk_s = int(math.ceil(meters * cfg.detour / cfg.walk_m_per_min * 60))
    if walk_s > WALK_ONLY_MAX_S:
        return
    now = int(time.time()) if now is None else now
    option = {
        "id": "walk", "walk_only": True,
        "leave_at": now, "depart_at": now, "arrive_at": now + walk_s,
        "duration_s": walk_s, "wait_s": 0, "walk_s": walk_s, "transfers": 0,
        "live": False, "fare_estimate": None,
        "legs": [{"mode": "walk", "duration_s": walk_s}],
    }
    # A bus or train that leaves the rider walking at least as far as walking there (one
    # that rides away from the destination, say) isn't worth offering.
    options = [o for o in result.get("options") or [] if o.get("walk_s", 0) < walk_s]
    result["options"] = options
    quickest = min((o["arrive_at"] for o in options), default=None)
    if quickest is None or option["arrive_at"] <= quickest + WALK_FIRST_S:
        options.insert(0, option)
    else:
        options.append(option)
    if len(options) == 1:
        result["notice"] = None      # "no trips found" no longer applies: walk there


def _service(request: Request) -> TripService:
    st = request.app.state
    if getattr(st, "trips", None) is None:
        st.trips = TripService(st.settings)
    return st.trips


def _ip(request: Request) -> str:
    return request.client.host if request.client else "unknown"


def _suggest(svc: TripService, q: str, session: str | None) -> tuple[list[dict], str]:
    """Suggestions from Places Autocomplete; the geocoder when Places isn't working."""
    if svc.places.available and time.time() >= svc.places_paused_until:
        try:
            return svc.places.autocomplete(q, session), "places"
        except GeocodeError as exc:   # incl. its budget: fall back for 10 minutes
            log.warning("places autocomplete failed, using geocoding: %s", exc)
            svc.places_paused_until = time.time() + 600
    return svc.geocoder.search(q), "geocode"


@router.get("/api/geocode")
def geocode(request: Request, q: str = "", session: str | None = None) -> JSONResponse:
    svc = _service(request)
    if svc.geo_limiter.check(_ip(request)):
        return JSONResponse({"results": [], "message": PLEASE_WAIT}, status_code=429)
    if not svc.geocoder.available and not svc.places.available:
        return JSONResponse({"results": [], "message": "Address search isn't set up yet."},
                            status_code=503)
    try:
        started = time.monotonic()
        found, via = _suggest(svc, q, session)
        _event(request, "address_search", detail={
            "results": len(found), "via": via,
            "ms": int((time.monotonic() - started) * 1000)})
        return JSONResponse({"results": found, "attribution": svc.geocoder.attribution})
    except BudgetSpent as exc:
        log.warning("geocode paused: %s", exc)
        return JSONResponse({"results": [], "message": "Address search is paused for now. "
                             "Use My location, or try again later."}, status_code=503)
    except GeocodeError as exc:
        log.warning("geocode failed: %s", exc)
        return JSONResponse({"results": [], "message": "Address search is busy. "
                             "Please try again in a moment."}, status_code=502)


@router.get("/api/place")
def place(request: Request, id: str = "", session: str | None = None) -> JSONResponse:
    """Where a picked Places suggestion is (suggestions carry no coordinates)."""
    svc = _service(request)
    if svc.geo_limiter.check(_ip(request)):
        return JSONResponse({"message": PLEASE_WAIT}, status_code=429)
    try:
        found = svc.places.details(id, session)
    except GeocodeError as exc:
        log.warning("place details failed: %s", exc)
        found = None
    if not found:
        return JSONResponse({"message": "Couldn't find that place. Please try another "
                             "suggestion."}, status_code=404)
    return JSONResponse(found)


@router.get("/api/reverse")
def reverse(request: Request, lat: float, lon: float) -> JSONResponse:
    svc = _service(request)
    if svc.geo_limiter.check(_ip(request)):
        return JSONResponse({"label": None}, status_code=429)
    if not in_region(lat, lon):
        return JSONResponse({"label": None, "outside_region": True})
    try:
        return JSONResponse({"label": svc.geocoder.reverse(lat, lon)})
    except GeocodeError:
        return JSONResponse({"label": None})


def _visitor(request: Request) -> str | None:
    chatlog = getattr(request.app.state, "chatlog", None)
    return chatlog.visitor_id(_ip(request)) if chatlog is not None else None


def _event(request: Request, event: str, **kw) -> None:
    chatlog = getattr(request.app.state, "chatlog", None)
    if chatlog is not None:
        chatlog.safe_record_event(chatlog.visitor_id(_ip(request)), event, **kw)


@router.post("/api/trip")
def trip(request: Request, body: TripRequestBody) -> JSONResponse:
    svc = _service(request)
    search_id = uuid.uuid4().hex[:12]
    chatlog = getattr(request.app.state, "chatlog", None)

    def log_search(outcome: str, result=None, ends=None, latency=None) -> None:
        if chatlog is None or body.refresh:
            return
        chatlog.safe_record_search(search_row(
            visitor_id=_visitor(request) or "", search_id=search_id,
            device=device_class(request.headers.get("user-agent")),
            origin=body.from_, destination=body.to, result=result, ends=ends,
            agencies=svc.agencies, latency_ms=latency, outcome=outcome))

    limiter = svc.refresh_limiter if body.refresh else svc.trip_limiter
    if limiter.check(_ip(request)):
        log_search("rate_limited")
        return JSONResponse({"options": [], "notice": PLEASE_WAIT}, status_code=429)
    for p in (body.from_, body.to):
        if not in_region(p.lat, p.lon):
            log_search("outside_region")
            return JSONResponse({"options": [], "notice": "This planner covers the DC, "
                                 "Maryland and Northern Virginia region."}, status_code=422)
    if body.depart_at and body.arrive_by:
        return JSONResponse({"options": [], "notice": "Choose a time to leave or a time to "
                             "arrive, not both."}, status_code=422)
    started = time.monotonic()
    try:
        result, ends = svc.plan(Point(body.from_.lat, body.from_.lon, body.from_.label),
                                Point(body.to.lat, body.to.lon, body.to.label),
                                depart_at=body.depart_at, arrive_by=body.arrive_by)
    except Exception:  # noqa: BLE001
        log.exception("trip planning failed")
        log_search("error", latency=int((time.monotonic() - started) * 1000))
        return JSONResponse({"options": [], "notice": "Sorry — something went wrong "
                             "planning that trip. Please try again."}, status_code=500)
    _reports(request, svc, result)
    latency = int((time.monotonic() - started) * 1000)
    log_search(result.get("outcome") or ("ok" if result["options"] else "no_trips"),
               result, ends, latency)
    result["search_id"] = search_id
    return JSONResponse(result)


def _reports(request: Request, svc: TripService, result: dict) -> None:
    """Recent rider reports about the lines and stops in these options."""
    reports = getattr(request.app.state, "reports", None)
    if reports is not None:
        try:
            reports.attach(result.get("options") or [], hours=svc.settings.reports_show_hours)
        except Exception:  # noqa: BLE001 - trips still work without them
            log.exception("attaching rider reports failed")


@router.post("/api/trip/chain")
def trip_chain(request: Request, body: ChainBody) -> Response:
    """A trip with stops along the way. Planning it counts as one search (its legs are
    planned together); planning the later legs again counts as a refresh."""
    svc = _service(request)
    again = body.refresh or body.start_at is not None
    limiter = svc.refresh_limiter if again else svc.trip_limiter
    if limiter.check(_ip(request)):
        return JSONResponse({"legs": [], "notice": PLEASE_WAIT}, status_code=429)
    if body.depart_at and body.arrive_by:
        return JSONResponse({"legs": [], "notice": "Choose a time to leave or a time to "
                             "arrive, not both."}, status_code=422)
    if body.from_leg >= len(body.stops) - 1 or (body.from_leg and body.start_at is None):
        return JSONResponse({"legs": [], "notice": "That part of the trip isn't there."},
                            status_code=422)
    for p in body.stops:
        if not in_region(p.lat, p.lon):
            return JSONResponse({"legs": [], "notice": "This planner covers the DC, "
                                 "Maryland and Northern Virginia region."}, status_code=422)
    points = [Point(p.lat, p.lon, p.label) for p in body.stops]
    stays = timed.stays([p.stay_min for p in body.stops[1:-1]], len(points) - 2)
    search_id = None if again else uuid.uuid4().hex[:12]
    # Each leg goes to the page as soon as it is planned (a line of JSON each), then the
    # whole trip's times: planning several legs takes a few seconds.
    lines: queue.Queue = queue.Queue()

    def leg_done(leg: dict) -> None:
        _reports(request, svc, leg["plan"])
        lines.put({"type": "leg", "leg": leg})

    def work() -> None:
        try:
            result = svc.plan_chain(points, stays, depart_at=body.depart_at,
                                    arrive_by=body.arrive_by, from_leg=body.from_leg,
                                    start_at=body.start_at, progress=leg_done)
            legs = result.pop("legs")
            result["legs_meta"] = [{k: x.get(k) for k in ("index", "chosen", "ready_at",
                                                          "spare_s")} for x in legs]
            result["search_id"] = search_id
            lines.put({"type": "done", **result})
            if search_id:
                _event(request, "trip_chain", search_id=search_id,
                       detail={"stops": result["stops"], "timing": result["timing"]["mode"],
                               "complete": result["complete"]})
        except Exception:  # noqa: BLE001
            log.exception("trip chain planning failed")
            lines.put({"type": "error", "notice": "Sorry — something went wrong planning "
                       "that trip. Please try again."})
        finally:
            lines.put(None)

    threading.Thread(target=work, name="trip-chain", daemon=True).start()

    def stream():
        while (line := lines.get()) is not None:
            yield json.dumps(line, separators=(",", ":")) + "\n"

    return StreamingResponse(stream(), media_type="application/x-ndjson",
                             headers={"Cache-Control": "no-store"})


@router.post("/api/trip/modes")
def trip_modes(request: Request, body: ModesBody) -> JSONResponse:
    """The rider's other ways to travel, after the transit options: their own bike
    (parked at a stop, brought on board, or the whole way), Capital Bikeshare, or a
    drive to a park & ride lot. Only those worth a look next to the transit ones."""
    svc = _service(request)
    modes = body.wanted()
    if not modes:
        return JSONResponse({"options": []})
    if svc.modes_limiter.check(_ip(request)):
        return JSONResponse({"options": [], "notice": PLEASE_WAIT}, status_code=429)
    for p in (body.from_, body.to):
        if not in_region(p.lat, p.lon):
            return JSONResponse({"options": []}, status_code=422)
    started = time.monotonic()
    try:
        result = svc.plan_modes(Point(body.from_.lat, body.from_.lon, body.from_.label),
                                Point(body.to.lat, body.to.lon, body.to.label), modes)
    except Exception:  # noqa: BLE001 - the transit options on screen still stand
        log.exception("planning bike/bikeshare/drive options failed")
        return JSONResponse({"options": [], "notice": "Couldn't check bike and car "
                             "options just now."}, status_code=500)
    found = result["options"]
    result["options"] = prune([v.model_dump() for v in body.against], found)
    _event(request, "modes_planned", search_id=body.search_id, detail={
        "modes": ",".join(sorted(modes)), "found": len(found),
        "shown": len(result["options"]), "ms": int((time.monotonic() - started) * 1000)})
    return JSONResponse(result)


# Page activity the browser may report (POST /api/events). Nothing personal: the
# detail holds a few short values (e.g. the referring site's name, a screen size).
EVENTS = {"page_view", "option_selected", "details_opened", "ask_about_trip",
          "report_from_trip", "assistant_opened", "report_form_opened", "location_used",
          "location_denied", "swap_places", "suggestion_picked", "account_opened",
          "saved_place_used", "saved_place_pin", "planner_opened", "assistant_trip",
          "starter_used", "conversation_reset", "about_opened", "aerolink_clicked",
          "explore_opened", "explore_stop", "explore_route", "explore_go", "explore_parking",
          "explore_event", "app_install_clicked", "app_installed", "panel_minimized",
          "panel_restored", "journey_started", "journey_step", "journey_done", "menu_opened",
          "trip_cleared", "trip_refreshed", "modes_changed", "station_3d",
          "journey_boarded", "journey_new_trip"}


class EventBody(BaseModel):
    event: str = Field(max_length=40)
    search_id: str | None = Field(default=None, max_length=24)
    option_index: int | None = Field(default=None, ge=0, le=50)
    detail: dict[str, str | int | float | bool | None] = Field(default_factory=dict,
                                                               max_length=8)


@router.post("/api/events")
def page_event(request: Request, body: EventBody) -> JSONResponse:
    svc = _service(request)
    if body.event not in EVENTS or svc.event_limiter.check(_ip(request)):
        return JSONResponse({"ok": False}, status_code=202)
    detail = {k[:30]: (v[:100] if isinstance(v, str) else v) for k, v in body.detail.items()}
    _event(request, body.event, search_id=body.search_id, option_index=body.option_index,
           detail=detail)
    return JSONResponse({"ok": True}, status_code=202)


def _walk_ends(db: Database, leg: WalkLeg) -> tuple[tuple, tuple, dict]:
    """Where a walk really starts and ends: a station's best exit or entrance."""
    ref = lambda s: (s.agency, s.stop_id) if s else None    # noqa: E731
    return walk_ends(db, (leg.from_.lat, leg.from_.lon), (leg.to.lat, leg.to.lon),
                     ref(leg.from_stop), ref(leg.to_stop))


@router.post("/api/trip/walks")
def trip_walks(request: Request, body: WalksBody) -> JSONResponse:
    """Walking directions for the walks of the trip option a rider is looking at: the path
    over real streets, distance, time at a gentle pace, turn-by-turn steps, and which
    station entrance to use. A walk comes back null when only the straight line is known."""
    svc = _service(request)
    if svc.walk_limiter.check(_ip(request)):
        return JSONResponse({"walks": [None] * len(body.walks)}, status_code=429)
    with Database(svc.settings.db_path) as db:
        ends = [_walk_ends(db, leg) if leg.mode == "walk"
                else ((leg.from_.lat, leg.from_.lon), (leg.to.lat, leg.to.lon), {})
                for leg in body.walks]
    # same_station: a == b, None
    found = svc.walks.routes([(a, b, leg.mode) for (a, b, _), leg in zip(ends, body.walks)])
    out = [({**f, **extra} if f else extra or None) for f, (_, _, extra) in zip(found, ends)]
    return JSONResponse({"walks": out, "available": svc.walks.available,
                         "attribution": ATTRIBUTION})


@router.post("/api/trip/live")
def trip_live(request: Request, body: LiveBody) -> JSONResponse:
    """Fresh live times for the rides of the option a rider is looking at."""
    svc = _service(request)
    if svc.trip_limiter.check(_ip(request)) == "day":
        return JSONResponse({"rides": []}, status_code=429)
    tz = ZoneInfo(svc.settings.timezone)
    now = datetime.now(tz)
    midnight = int(datetime.combine(now.date(), datetime.min.time(), tz).timestamp())
    out = []
    for r in body.rides:
        if not svc.agencies.get(r.agency, {}).get("has_realtime"):
            continue
        sched = r.scheduled - midnight if r.scheduled else None
        hit, _ = svc.realtime.lookup(r.agency, r.stop_id, r.trip_id, None, sched, now.date())
        if hit:
            delay = hit["delay"]
            if delay is None and hit["dep_s"] is not None and sched is not None:
                delay = hit["dep_s"] - sched       # feeds that give times, not delays
            out.append({"trip_id": r.trip_id, "live": hit["live"],
                        "cancelled": hit["cancelled"], "delay_s": delay,
                        "expected": midnight + hit["dep_s"] if hit["dep_s"] is not None
                        else None})
    return JSONResponse({"rides": out, "live_available": svc.realtime.available()})


@router.get("/api/board")
def station_board(request: Request, station: str = "") -> JSONResponse:
    """A Metrorail station's next trains, per platform (planning/board.py)."""
    svc = _service(request)
    if svc.board_limiter.check(_ip(request)):
        return JSONResponse({"message": "That's a lot of look-ups. Please wait a minute."},
                            status_code=429)
    station = station.strip()[:40]
    found = svc.board(station) if station.startswith("STN_") else None
    if found is None:
        return JSONResponse({"message": "That isn't a Metrorail station."}, status_code=404)
    return JSONResponse(found, headers={"Cache-Control": "no-store"})
