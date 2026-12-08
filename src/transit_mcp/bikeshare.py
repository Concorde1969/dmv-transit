"""Capital Bikeshare from its public GBFS feed (Lyft): the stations, and the bikes and
empty docks at each right now.

Station locations are kept for a day; bikes and docks for the feed's own ``ttl``
(a minute). Anything that goes wrong leaves the last good copy, or no stations at all:
the planner then simply doesn't offer bikeshare.
"""

from __future__ import annotations

import logging
import math
import threading
import time

import httpx

from transit_mcp.ingest.gtfs.clusters import haversine_m

log = logging.getLogger("transit_mcp.bikeshare")

ATTRIBUTION = "Bike and dock counts from Capital Bikeshare's live feed"
INFO_TTL_S = 24 * 3600


class Bikeshare:
    def __init__(self, gbfs_url: str | None, *, http: httpx.Client | None = None,
                 user_agent: str = "transit-mcp"):
        self.gbfs_url = gbfs_url
        self.http = http or httpx.Client(timeout=8.0, headers={"User-Agent": user_agent})
        self._lock = threading.Lock()
        self._feeds: dict[str, str] = {}
        self._info: tuple[float, dict[str, dict]] = (0.0, {})
        self._status: tuple[float, float, dict[str, dict]] = (0.0, 60.0, {})
        self._system: dict = {}
        self._prices: list[dict] = []
        self._failed_at = 0.0

    @classmethod
    def from_settings(cls, settings, http: httpx.Client | None = None) -> Bikeshare:
        return cls(settings.bikeshare_gbfs_url or None, http=http,
                   user_agent=settings.http_user_agent)

    @property
    def available(self) -> bool:
        return bool(self.gbfs_url)

    # -- feeds ---------------------------------------------------------------------------
    def _get(self, url: str) -> dict:
        r = self.http.get(url)
        r.raise_for_status()
        return r.json()

    def _discover(self) -> None:
        if self._feeds:
            return
        body = self._get(self.gbfs_url)
        langs = body.get("data") or {}
        feeds = (langs.get("en") or next(iter(langs.values()), {})).get("feeds", [])
        self._feeds = {f["name"]: f["url"] for f in feeds}

    def _refresh(self) -> None:
        now = time.time()
        if now - self._failed_at < 60:       # it just failed: don't hammer it
            return
        try:
            self._discover()
            if now - self._info[0] > INFO_TTL_S:
                stations = self._get(self._feeds["station_information"])["data"]["stations"]
                self._info = (now, {s["station_id"]: s for s in stations
                                    if s.get("lat") is not None})
                if "system_information" in self._feeds:
                    self._system = self._get(self._feeds["system_information"]).get("data", {})
                if "system_pricing_plans" in self._feeds:
                    self._prices = (self._get(self._feeds["system_pricing_plans"])
                                    .get("data", {}).get("plans", []))
            at, ttl, _ = self._status
            if now - at > ttl:
                body = self._get(self._feeds["station_status"])
                self._status = (now, float(max(30, min(body.get("ttl") or 60, 300))),
                                {s["station_id"]: s for s in body["data"]["stations"]})
        except (httpx.HTTPError, KeyError, ValueError, TypeError) as exc:
            log.warning("bikeshare: feed unavailable: %s", exc)
            self._failed_at = now

    # -- answers -------------------------------------------------------------------------
    def stations_near(self, lat: float, lon: float, radius_m: float, *,
                      need: str | None = None) -> list[dict]:
        """Working stations within ``radius_m``, nearest first: name, lat, lon,
        distance_m, bikes, ebikes, docks. ``need`` "bike" or "dock" keeps only stations
        with a bike to rent or an empty dock right now."""
        if not self.available:
            return []
        with self._lock:
            self._refresh()
            info, status = self._info[1], self._status[2]
        dlat = radius_m / 111_320.0
        dlon = radius_m / (111_320.0 * max(math.cos(math.radians(lat)), 0.1))
        out = []
        for sid, s in info.items():
            if abs(s["lat"] - lat) > dlat or abs(s["lon"] - lon) > dlon:
                continue
            st = status.get(sid)
            if not st or not st.get("is_installed", 1):
                continue
            bikes = int(st.get("num_bikes_available") or 0)
            docks = int(st.get("num_docks_available") or 0)
            if need == "bike" and (not st.get("is_renting", 1) or bikes < 1):
                continue
            if need == "dock" and (not st.get("is_returning", 1) or docks < 1):
                continue
            d = haversine_m(lat, lon, s["lat"], s["lon"])
            if d <= radius_m:
                out.append({"station_id": sid, "name": s.get("name") or "Bikeshare station",
                            "lat": s["lat"], "lon": s["lon"], "distance_m": round(d),
                            "bikes": bikes, "ebikes": int(st.get("num_ebikes_available") or 0),
                            "docks": docks})
        out.sort(key=lambda x: x["distance_m"])
        return out

    def info(self) -> dict:
        """The system's name, its sign-up page, and the prices its feed lists (each plan's
        own description, e.g. "$1.00 unlock fee, $0.15 per minute.")."""
        with self._lock:
            self._refresh()
            system, prices = dict(self._system), list(self._prices)
        return {"name": system.get("name") or "Capital Bikeshare",
                "url": system.get("purchase_url") or system.get("url"),
                "prices": [{"name": p.get("name"), "description": p.get("description")}
                           for p in prices if p.get("description")]}
