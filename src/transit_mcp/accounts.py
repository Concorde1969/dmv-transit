"""Accounts: visitors save their hotel or home and the places they want to visit, then
pick them with one tap when planning a trip.

Visitors sign in by email (``mailer.py``): they type their address and type back the
6-digit code we send. A code works for 10 minutes and for 5 tries. There are no
passwords.

Signed-in browsers hold a random session token in an HttpOnly cookie; only its hash is
stored.

Everything lives in its own SQLite file (``ACCOUNTS_DB``), separate from the chat log:
accounts are never linked to the anonymous usage log. An account and its places are
deleted when the visitor deletes it, or after ``ACCOUNTS_INACTIVE_DAYS`` without a
visit (:meth:`AccountStore.prune`).
"""

from __future__ import annotations

import hashlib
import hmac
import json
import logging
import re
import secrets
import sqlite3
import threading
import time
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from pathlib import Path

log = logging.getLogger("transit_mcp.accounts")

CODE_TTL_S = 10 * 60
CODE_TRIES = 5
SESSION_TTL_S = 90 * 86_400
KINDS = ("hotel", "home", "attraction", "work", "other")
EMAIL = re.compile(r"^[^\s@<>()\[\],;:\"]{1,64}@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$")
MAX_PLAN_STOPS = 100
MAX_TRIPS = 30
MAX_TRIP_STOPS = 3
HHMM = re.compile(r"^([01]\d|2[0-3]):[0-5]\d$")
USERS_TABLE = """
CREATE TABLE IF NOT EXISTS {name} (
    id            INTEGER PRIMARY KEY,
    email         TEXT UNIQUE,                    -- lower case; how the visitor signs in
    -- Left from password sign-in (removed 2026-11-04); always empty now.
    username      TEXT UNIQUE COLLATE NOCASE,
    password_hash TEXT,
    recovery_hash TEXT,
    failed_logins INTEGER NOT NULL DEFAULT 0,
    locked_until  REAL NOT NULL DEFAULT 0,
    created_at    TEXT NOT NULL,
    last_seen     TEXT NOT NULL                   -- UTC date, for deleting unused accounts
);
"""

SCHEMA = """
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
""" + USERS_TABLE.format(name="users") + """
-- One code at a time per email address; only its keyed hash is kept.
CREATE TABLE IF NOT EXISTS login_codes (
    email       TEXT PRIMARY KEY,
    code_hash   TEXT NOT NULL,
    expires_at  REAL NOT NULL,
    tries       INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS sessions (
    token_hash  TEXT PRIMARY KEY,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at  REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
-- Saved places. Dates: a hotel stay (check-in, check-out) or a planned visit (start).
CREATE TABLE IF NOT EXISTS places (
    id          INTEGER PRIMARY KEY,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name        TEXT NOT NULL,
    kind        TEXT NOT NULL,             -- hotel | home | attraction | work | other
    lat         REAL NOT NULL,
    lon         REAL NOT NULL,
    address     TEXT,
    start_date  TEXT,
    end_date    TEXT,
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_places_user ON places(user_id);
-- The trip plan: places to be at on a day, with the times that matter (local HH:MM).
CREATE TABLE IF NOT EXISTS plan_stops (
    id              INTEGER PRIMARY KEY,
    user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    day             TEXT NOT NULL,             -- YYYY-MM-DD
    arrive_by       TEXT,                      -- must be there by
    leave_at        TEXT,                      -- will leave at
    name            TEXT NOT NULL,
    lat             REAL NOT NULL,
    lon             REAL NOT NULL,
    address         TEXT,
    google_place_id TEXT,
    notes           TEXT,
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_plan_stops_user ON plan_stops(user_id, day);
-- Saved trips: the start (empty: wherever the rider is), stops along the way with the
-- time spent at each, and the destination, as JSON. Not the times: a saved trip is
-- planned again when it's opened.
CREATE TABLE IF NOT EXISTS saved_trips (
    id          INTEGER PRIMARY KEY,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name        TEXT NOT NULL,
    trip_json   TEXT NOT NULL,
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_saved_trips_user ON saved_trips(user_id);
"""


def normalize_email(email: str) -> str | None:
    """The address in lower case, or None if it doesn't look like one."""
    e = (email or "").strip().lower()
    return e if len(e) <= 254 and EMAIL.match(e) else None


def _sha(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _utc_now() -> str:
    return datetime.now(UTC).isoformat(timespec="seconds")


@dataclass
class PlaceInput:
    name: str
    kind: str
    lat: float
    lon: float
    address: str | None = None
    start_date: date | None = None
    end_date: date | None = None


@dataclass
class TripInput:
    """A trip to save: ``start`` None means wherever the rider is when they open it."""
    name: str
    start: dict | None
    stops: list[dict]
    to: dict


class PlaceError(ValueError):
    """A saved place the store won't accept (shown to the visitor)."""


@dataclass
class PlanStop:
    day: date
    name: str
    lat: float
    lon: float
    arrive_by: str | None = None
    leave_at: str | None = None
    address: str | None = None
    google_place_id: str | None = None
    notes: str | None = None


class AccountStore:
    def __init__(self, path: str | Path, *, secret: str | None = None,
                 max_places: int = 50, clock=time.time):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.max_places = max_places
        self._clock = clock
        self._lock = threading.Lock()
        self.conn = sqlite3.connect(str(self.path), check_same_thread=False)
        self.conn.row_factory = sqlite3.Row
        self.conn.executescript(SCHEMA)
        self._migrate()
        self._secret = (secret or self._stored_secret()).encode("utf-8")

    @classmethod
    def from_settings(cls, settings) -> AccountStore:
        return cls(settings.accounts_db, secret=settings.accounts_secret,
                   max_places=settings.accounts_max_places)

    def close(self) -> None:
        self.conn.close()

    def _migrate(self) -> None:
        """Bring an older database up to date, keeping every email account, session and
        place: make room for the columns password sign-in added (a very old table had a
        required email), then delete the password accounts, which can't sign in now."""
        cols = {r["name"] for r in self.conn.execute("PRAGMA table_info(users)")}
        if "username" not in cols:
            self.conn.execute("PRAGMA foreign_keys = OFF")
            try:
                with self.conn:
                    self.conn.execute(USERS_TABLE.format(name="users_new"))
                    self.conn.execute(
                        "INSERT INTO users_new (id, email, created_at, last_seen) "
                        "SELECT id, email, created_at, last_seen FROM users")
                    self.conn.execute("DROP TABLE users")
                    self.conn.execute("ALTER TABLE users_new RENAME TO users")
            finally:
                self.conn.execute("PRAGMA foreign_keys = ON")
        orphans = [r["id"] for r in self.conn.execute("SELECT id FROM users WHERE email IS NULL")]
        for user_id in orphans:
            self.delete_user(user_id)
        if orphans:
            log.info("accounts: deleted %d password-only account(s); sign-in is by email",
                     len(orphans))

    def _stored_secret(self) -> str:
        with self._lock:
            row = self.conn.execute("SELECT value FROM meta WHERE key = 'secret'").fetchone()
            if row:
                return row["value"]
            secret = secrets.token_hex(32)
            self.conn.execute("INSERT INTO meta (key, value) VALUES ('secret', ?)", (secret,))
            self.conn.commit()
            return secret

    def _code_hash(self, email: str, code: str) -> str:
        return hmac.new(self._secret, f"{email}:{code}".encode(), hashlib.sha256).hexdigest()

    def _new_session(self, user_id: int) -> str:
        """Call with the lock held; the caller commits."""
        token = secrets.token_urlsafe(32)
        self.conn.execute("INSERT INTO sessions (token_hash, user_id, expires_at) "
                          "VALUES (?, ?, ?)", (_sha(token), user_id,
                                               self._clock() + SESSION_TTL_S))
        return token

    @staticmethod
    def _user(row) -> dict:
        return {"id": row["id"], "email": row["email"]}

    # -- sign-in codes -----------------------------------------------------------------
    def issue_code(self, email: str) -> str:
        """A new 6-digit code for ``email`` (any earlier one stops working)."""
        code = f"{secrets.randbelow(1_000_000):06d}"
        with self._lock:
            self.conn.execute(
                "INSERT INTO login_codes (email, code_hash, expires_at, tries) "
                "VALUES (?, ?, ?, 0) ON CONFLICT(email) DO UPDATE SET "
                "code_hash = excluded.code_hash, expires_at = excluded.expires_at, tries = 0",
                (email, self._code_hash(email, code), self._clock() + CODE_TTL_S))
            self.conn.commit()
        return code

    def check_code(self, email: str, code: str) -> bool:
        """True once for the right, unexpired code; each wrong try counts."""
        code = re.sub(r"\D", "", code or "")
        with self._lock:
            row = self.conn.execute("SELECT * FROM login_codes WHERE email = ?",
                                    (email,)).fetchone()
            if row is None or row["expires_at"] < self._clock() or row["tries"] >= CODE_TRIES:
                return False
            if len(code) == 6 and hmac.compare_digest(row["code_hash"],
                                                      self._code_hash(email, code)):
                self.conn.execute("DELETE FROM login_codes WHERE email = ?", (email,))
                self.conn.commit()
                return True
            self.conn.execute("UPDATE login_codes SET tries = tries + 1 WHERE email = ?",
                              (email,))
            self.conn.commit()
            return False

    # -- users and sessions ------------------------------------------------------------
    def sign_in(self, email: str) -> tuple[dict, str, bool]:
        """(user, session token, whether the account is new) for a checked email."""
        now = _utc_now()
        with self._lock:
            row = self.conn.execute("SELECT * FROM users WHERE email = ?", (email,)).fetchone()
            created = row is None
            if created:
                cur = self.conn.execute("INSERT INTO users (email, created_at, last_seen) "
                                        "VALUES (?, ?, ?)", (email, now, now[:10]))
                user_id = cur.lastrowid
            else:
                user_id = row["id"]
                self.conn.execute("UPDATE users SET last_seen = ? WHERE id = ?",
                                  (now[:10], user_id))
            token = self._new_session(user_id)
            self.conn.commit()
        return {"id": user_id, "email": email}, token, created

    def user_for_token(self, token: str | None) -> dict | None:
        """The signed-in user, or None. Using a session keeps it alive for 90 days."""
        if not token or len(token) > 100:
            return None
        with self._lock:
            row = self.conn.execute(
                "SELECT u.id, u.email, u.last_seen, s.expires_at FROM sessions s "
                "JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?",
                (_sha(token),)).fetchone()
            if row is None or row["expires_at"] < self._clock():
                return None
            today = _utc_now()[:10]
            if row["last_seen"] != today:
                self.conn.execute("UPDATE users SET last_seen = ? WHERE id = ?",
                                  (today, row["id"]))
                self.conn.execute("UPDATE sessions SET expires_at = ? WHERE token_hash = ?",
                                  (self._clock() + SESSION_TTL_S, _sha(token)))
                self.conn.commit()
        return self._user(row)

    def sign_out(self, token: str | None) -> None:
        if token:
            with self._lock:
                self.conn.execute("DELETE FROM sessions WHERE token_hash = ?", (_sha(token),))
                self.conn.commit()

    def delete_user(self, user_id: int) -> None:
        """The account, its places and its sessions."""
        with self._lock:
            for table, col in (("places", "user_id"), ("plan_stops", "user_id"),
                               ("saved_trips", "user_id"), ("sessions", "user_id"),
                               ("users", "id")):
                self.conn.execute(f"DELETE FROM {table} WHERE {col} = ?", (user_id,))
            self.conn.commit()

    # -- places --------------------------------------------------------------------------
    @staticmethod
    def _place(row: sqlite3.Row) -> dict:
        return {k: row[k] for k in ("id", "name", "kind", "lat", "lon", "address",
                                    "start_date", "end_date")}

    def places(self, user_id: int) -> list[dict]:
        with self._lock:
            rows = self.conn.execute("SELECT * FROM places WHERE user_id = ? ORDER BY id",
                                     (user_id,)).fetchall()
        return [self._place(r) for r in rows]

    @staticmethod
    def _values(p: PlaceInput) -> tuple:
        name = " ".join((p.name or "").split())[:80]
        if not name:
            raise PlaceError("Please give the place a name.")
        if p.kind not in KINDS:
            raise PlaceError("Please pick what kind of place this is.")
        start, end = p.start_date, p.end_date
        if p.kind != "hotel":
            end = None                      # only hotel stays have an end date
        if start and end and end < start:
            raise PlaceError("The check-out date is before the check-in date.")
        address = " ".join((p.address or "").split())[:200] or None
        return (name, p.kind, round(p.lat, 6), round(p.lon, 6), address,
                start.isoformat() if start else None, end.isoformat() if end else None)

    def add_place(self, user_id: int, p: PlaceInput) -> dict:
        values = self._values(p)
        now = _utc_now()
        with self._lock:
            (n,) = self.conn.execute("SELECT COUNT(*) FROM places WHERE user_id = ?",
                                     (user_id,)).fetchone()
            if n >= self.max_places:
                raise PlaceError(f"You can save up to {self.max_places} places. "
                                 "Delete one to add another.")
            cur = self.conn.execute(
                "INSERT INTO places (user_id, name, kind, lat, lon, address, start_date, "
                "end_date, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (user_id, *values, now, now))
            self.conn.commit()
            row = self.conn.execute("SELECT * FROM places WHERE id = ?",
                                    (cur.lastrowid,)).fetchone()
        return self._place(row)

    def update_place(self, user_id: int, place_id: int, p: PlaceInput) -> dict | None:
        values = self._values(p)
        with self._lock:
            cur = self.conn.execute(
                "UPDATE places SET name = ?, kind = ?, lat = ?, lon = ?, address = ?, "
                "start_date = ?, end_date = ?, updated_at = ? WHERE id = ? AND user_id = ?",
                (*values, _utc_now(), place_id, user_id))
            self.conn.commit()
            if not cur.rowcount:
                return None
            row = self.conn.execute("SELECT * FROM places WHERE id = ?", (place_id,)).fetchone()
        return self._place(row)

    def delete_place(self, user_id: int, place_id: int) -> bool:
        with self._lock:
            cur = self.conn.execute("DELETE FROM places WHERE id = ? AND user_id = ?",
                                    (place_id, user_id))
            self.conn.commit()
        return bool(cur.rowcount)

    # -- saved trips -------------------------------------------------------------------
    @staticmethod
    def _trip(row: sqlite3.Row) -> dict:
        return {"id": row["id"], "name": row["name"], **json.loads(row["trip_json"])}

    def trips(self, user_id: int) -> list[dict]:
        with self._lock:
            rows = self.conn.execute("SELECT * FROM saved_trips WHERE user_id = ? "
                                     "ORDER BY updated_at DESC, id DESC", (user_id,)).fetchall()
        return [self._trip(r) for r in rows]

    @staticmethod
    def _trip_values(trip: TripInput) -> tuple[str, str]:
        name = " ".join((trip.name or "").split())[:80]
        if not name:
            raise PlaceError("Please give the trip a name.")
        if len(trip.stops) > MAX_TRIP_STOPS:
            raise PlaceError(f"A trip can have up to {MAX_TRIP_STOPS} stops along the way.")

        def point(p: dict | None, stay: bool = False) -> dict | None:
            if p is None:
                return None
            out = {"lat": round(float(p["lat"]), 6), "lon": round(float(p["lon"]), 6),
                   "label": " ".join(str(p.get("label") or "").split())[:120] or "A place",
                   "address": (" ".join(str(p.get("address") or "").split())[:200] or None)}
            if stay:
                out["stay_min"] = max(0, min(720, int(p.get("stay_min") or 0)))
            return out
        body = {"from": point(trip.start), "stops": [point(x, stay=True) for x in trip.stops],
                "to": point(trip.to)}
        return name, json.dumps(body, ensure_ascii=False)

    def add_trip(self, user_id: int, trip: TripInput) -> dict:
        name, body = self._trip_values(trip)
        now = _utc_now()
        with self._lock:
            (n,) = self.conn.execute("SELECT COUNT(*) FROM saved_trips WHERE user_id = ?",
                                     (user_id,)).fetchone()
            if n >= MAX_TRIPS:
                raise PlaceError(f"You can save up to {MAX_TRIPS} trips. Delete one to "
                                 "save another.")
            cur = self.conn.execute(
                "INSERT INTO saved_trips (user_id, name, trip_json, created_at, updated_at) "
                "VALUES (?, ?, ?, ?, ?)", (user_id, name, body, now, now))
            self.conn.commit()
            row = self.conn.execute("SELECT * FROM saved_trips WHERE id = ?",
                                    (cur.lastrowid,)).fetchone()
        return self._trip(row)

    def rename_trip(self, user_id: int, trip_id: int, name: str) -> dict | None:
        name = " ".join((name or "").split())[:80]
        if not name:
            raise PlaceError("Please give the trip a name.")
        with self._lock:
            cur = self.conn.execute("UPDATE saved_trips SET name = ?, updated_at = ? "
                                    "WHERE id = ? AND user_id = ?",
                                    (name, _utc_now(), trip_id, user_id))
            self.conn.commit()
            if not cur.rowcount:
                return None
            row = self.conn.execute("SELECT * FROM saved_trips WHERE id = ?",
                                    (trip_id,)).fetchone()
        return self._trip(row)

    def delete_trip(self, user_id: int, trip_id: int) -> bool:
        with self._lock:
            cur = self.conn.execute("DELETE FROM saved_trips WHERE id = ? AND user_id = ?",
                                    (trip_id, user_id))
            self.conn.commit()
        return bool(cur.rowcount)

    # -- the trip plan -----------------------------------------------------------------
    _STOP = ("id", "day", "arrive_by", "leave_at", "name", "lat", "lon", "address",
             "google_place_id", "notes")

    def plan(self, user_id: int, day: str | None = None) -> list[dict]:
        """Stops in order: by day, then by the first time given, then as added."""
        sql = "SELECT * FROM plan_stops WHERE user_id = ?"
        args: tuple = (user_id,)
        if day:
            sql, args = sql + " AND day = ?", (user_id, day)
        with self._lock:
            rows = self.conn.execute(
                sql + " ORDER BY day, COALESCE(arrive_by, leave_at, '99:99'), id", args).fetchall()
        return [{k: r[k] for k in self._STOP} for r in rows]

    @staticmethod
    def _stop_values(s: PlanStop) -> tuple:
        name = " ".join((s.name or "").split())[:80]
        if not name:
            raise PlaceError("Please give the stop a name.")
        for t in (s.arrive_by, s.leave_at):
            if t and not HHMM.match(t):
                raise PlaceError("Times must be 24-hour HH:MM, like 09:30 or 14:00.")
        if s.arrive_by and s.leave_at and s.leave_at < s.arrive_by:
            raise PlaceError("The time to leave is before the time to arrive.")
        clean = lambda v, n: " ".join((v or "").split())[:n] or None  # noqa: E731
        return (s.day.isoformat(), s.arrive_by or None, s.leave_at or None, name,
                round(s.lat, 6), round(s.lon, 6), clean(s.address, 200),
                clean(s.google_place_id, 300), clean(s.notes, 300))

    def add_stop(self, user_id: int, s: PlanStop) -> dict:
        values = self._stop_values(s)
        now = _utc_now()
        with self._lock:
            (n,) = self.conn.execute("SELECT COUNT(*) FROM plan_stops WHERE user_id = ?",
                                     (user_id,)).fetchone()
            if n >= MAX_PLAN_STOPS:
                raise PlaceError(f"A plan can have up to {MAX_PLAN_STOPS} stops. "
                                 "Remove some to add more.")
            cur = self.conn.execute(
                "INSERT INTO plan_stops (user_id, day, arrive_by, leave_at, name, lat, lon, "
                "address, google_place_id, notes, created_at, updated_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", (user_id, *values, now, now))
            self.conn.commit()
            row = self.conn.execute("SELECT * FROM plan_stops WHERE id = ?",
                                    (cur.lastrowid,)).fetchone()
        return {k: row[k] for k in self._STOP}

    def update_stop(self, user_id: int, stop_id: int, **changes) -> dict | None:
        """Change a stop's day (a date), times or notes; "" clears a time or note."""
        with self._lock:
            row = self.conn.execute("SELECT * FROM plan_stops WHERE id = ? AND user_id = ?",
                                    (stop_id, user_id)).fetchone()
        if row is None:
            return None
        cur = {k: row[k] for k in self._STOP}
        day = changes.get("day") or date.fromisoformat(cur["day"])
        merged = PlanStop(day=day, name=cur["name"], lat=cur["lat"], lon=cur["lon"],
                          address=cur["address"], google_place_id=cur["google_place_id"],
                          **{k: (changes[k] if changes.get(k) is not None else cur[k]) or None
                             for k in ("arrive_by", "leave_at", "notes")})
        values = self._stop_values(merged)
        with self._lock:
            self.conn.execute(
                "UPDATE plan_stops SET day = ?, arrive_by = ?, leave_at = ?, name = ?, lat = ?, "
                "lon = ?, address = ?, google_place_id = ?, notes = ?, updated_at = ? "
                "WHERE id = ? AND user_id = ?", (*values, _utc_now(), stop_id, user_id))
            self.conn.commit()
            row = self.conn.execute("SELECT * FROM plan_stops WHERE id = ?", (stop_id,)).fetchone()
        return {k: row[k] for k in self._STOP}

    def delete_stop(self, user_id: int, stop_id: int) -> bool:
        with self._lock:
            cur = self.conn.execute("DELETE FROM plan_stops WHERE id = ? AND user_id = ?",
                                    (stop_id, user_id))
            self.conn.commit()
        return bool(cur.rowcount)

    # -- housekeeping ------------------------------------------------------------------
    def prune(self, inactive_days: int) -> int:
        """Drop used-up codes and sessions, and accounts unused for ``inactive_days``.
        Returns the number of accounts deleted."""
        now = self._clock()
        cutoff = (datetime.now(UTC) - timedelta(days=inactive_days)).date().isoformat()
        with self._lock:
            self.conn.execute("DELETE FROM login_codes WHERE expires_at < ?", (now,))
            self.conn.execute("DELETE FROM sessions WHERE expires_at < ?", (now,))
            stale = [r[0] for r in self.conn.execute(
                "SELECT id FROM users WHERE last_seen < ?", (cutoff,))]
            for user_id in stale:
                self.conn.execute("DELETE FROM places WHERE user_id = ?", (user_id,))
                self.conn.execute("DELETE FROM plan_stops WHERE user_id = ?", (user_id,))
                self.conn.execute("DELETE FROM sessions WHERE user_id = ?", (user_id,))
                self.conn.execute("DELETE FROM users WHERE id = ?", (user_id,))
            self.conn.commit()
        return len(stale)
