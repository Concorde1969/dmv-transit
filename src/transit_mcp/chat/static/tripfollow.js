// Live trip mode: where the rider is on their trip, from GPS and the ride's own times.
// No page access: app.js feeds it the trip's legs, each position fix and the time, and gets
// back which step the rider is on and what's next. The rider's location stays here.
//
// GPS leads while there's a trusted fix. With none for NO_FIX_S (tunnels, underground
// stations), progress goes by the ride's stop times (`calls`, from the planner, moved by
// live delays in app.js). Progress never moves backward.
//
// One stray fix mustn't move the rider ahead: a stop only counts if the ride could be there
// by now (its time is at most AHEAD_S away), nothing past the first stop counts before the
// ride leaves, and a stop reached well before its time needs a second fix to agree.
//
// Once a ride has left, `boarding` says whether the rider made it: "boarded" (GPS moving
// along it faster than walking, or they said Yes), "missed" (clearly not on it), or "unsure" (app.js asks "Did
// you make the train?"). It never decides on a new trip; app.js waits for the rider.

export const LIMITS = {
  ACCURACY_M: 75,      // a fix counts if it's this accurate or better
  FIX_AGE_S: 30,       // ... and younger than this
  SNAP_M: 250,         // on a ride: this close to its line of stops
  NO_FIX_S: 60,        // no trusted fix this long: go by time
  ARRIVE_M: 40,        // this close to a walk's end: arrived there
  AT_STOP_M: 100,      // on a ride: this close to a stop is at it (platforms are long)
  MISSED_FAR_M: 400,   // after it leaves: this far from the boarding stop, off the line
  MISSED_STAY_S: 180,  // ... or still at the stop this long after it left (live times only)
  AHEAD_S: 240,        // a fix can't put the rider at a stop due more than this far ahead
  EARLY_S: 90,         // a stop reached sooner than this before its time needs two fixes
  DEPART_SLACK_S: 60,  // before the ride leaves (less this), the rider is at its first stop
  RIDING_MPS: 3,       // seen at the stop, then along the line faster than this: on board
  NEAR_S: 120,         // a ride without its stops: "get off soon" this long before the end
  NEAR_M: 600,         // ... or this close to where they get off
};

export function metersBetween(a, b) {
  const r = Math.PI / 180, x = (b.lon - a.lon) * r * Math.cos(((a.lat + b.lat) / 2) * r);
  return Math.hypot(x, (b.lat - a.lat) * r) * 6371000;
}

// Distance from p to the segment a-b (meters, on a local flat projection).
function toSegment(p, a, b) {
  const k = Math.cos(p.lat * Math.PI / 180), m = 111320;
  const ax = (a.lon - p.lon) * k * m, ay = (a.lat - p.lat) * m;
  const bx = (b.lon - p.lon) * k * m, by = (b.lat - p.lat) * m;
  const dx = bx - ax, dy = by - ay, len = dx * dx + dy * dy;
  const t = len ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len)) : 0;
  return Math.hypot(ax + t * dx, ay + t * dy);
}

// A ride's stops with times; without `calls` (an older plan), just where it's boarded and left.
function stopsOf(leg) {
  if (leg.calls?.length >= 2) return leg.calls;
  return [{ name: leg.board.name, lat: leg.board.lat, lon: leg.board.lon, time: leg.board.expected },
    { name: leg.alight.name, lat: leg.alight.lat, lon: leg.alight.lon, time: leg.alight.expected }];
}

// Order of positions along the trip: a walk (stop -1), then each stop of a ride, then arrived.
const rank = (p) => p.leg * 10000 + (p.arrived ? 9999 : p.stop + 1);

export function createTracker(legs, destination) {
  let best = { leg: 0, stop: legs[0]?.mode === "ride" ? 0 : -1 };
  let lastFix = null, lastRaw = null, startedAt = null;
  const onBoard = new Set(), confirmed = new Set(), missed = new Set();   // by leg index
  const seenAtStop = new Map();   // ride -> when the rider was last at its first stop
  // Each ride's departure as last seen, and when a live update moved it (an early bus has
  // only "left" from the moment the rider could know).
  const dep = new Map(), depMovedAt = new Map();
  legs.forEach((l, i) => { if (l.mode === "ride") dep.set(i, stopsOf(l)[0].time); });

  const legEnd = (i) => {
    const leg = legs[i];
    if (leg.to?.lat != null) return leg.to;
    const next = legs[i + 1];
    return next?.mode === "ride" ? stopsOf(next)[0] : destination;
  };
  const nextRide = (i) => legs.slice(i + 1).find((l) => l.mode === "ride");

  // How close counts as at a stop: AT_STOP_M, or half the way from the stop before.
  const atStop = (stops, j) => Math.min(LIMITS.AT_STOP_M,
    j > 0 ? metersBetween(stops[j - 1], stops[j]) / 2 : LIMITS.AT_STOP_M);

  // The last stop passed on a ride, from a fix: the nearest part of its line of stops at or
  // after `from` that the ride could have reached by `now`, if within SNAP_M; a stop counts
  // once the fix is at it. Before the ride leaves, only its first stop.
  function snap(f, stops, from, now) {
    const last = stops.length - 1;
    if (from >= last) return metersBetween(f, stops[last]) <= atStop(stops, last) ? last : null;
    let seg = -1, d = Infinity;
    for (let j = from; j < last && stops[j].time <= now + LIMITS.AHEAD_S; j++) {
      const dj = toSegment(f, stops[j], stops[j + 1]);
      if (dj < d) { d = dj; seg = j; }
    }
    if (seg < 0 || d > LIMITS.SNAP_M) return null;
    const k = metersBetween(f, stops[seg + 1]) <= atStop(stops, seg + 1) ? seg + 1 : seg;
    return now < stops[0].time - LIMITS.DEPART_SLACK_S ? Math.min(k, 0) : k;
  }

  // Where a trusted fix puts the rider, searching forward from where they've got to.
  function gpsPosition(f, now) {
    let onWalk = null;
    for (let i = best.leg; i < legs.length; i++) {
      const leg = legs[i];
      if (leg.mode !== "ride") {
        // A walk after a ride: only once that ride could have got there.
        const before = legs.slice(0, i).reverse().find((l) => l.mode === "ride");
        const reachable = i === best.leg || !before
          || stopsOf(before)[stopsOf(before).length - 1].time <= now + LIMITS.AHEAD_S;
        if (reachable && metersBetween(f, legEnd(i)) <= LIMITS.ARRIVE_M) {
          if (i === legs.length - 1) return { leg: i, stop: -1, arrived: true };
          return { leg: i + 1, stop: legs[i + 1].mode === "ride" ? 0 : -1 };
        }
        if (i === best.leg) onWalk = { leg: i, stop: -1 };
        continue;
      }
      const stops = stopsOf(leg), from = i === best.leg ? Math.max(0, best.stop) : 0;
      const k = snap(f, stops, from, now);
      // Off, and already at the next stop (across the street) or the destination: on to the
      // walk after it. Only once "Get off here" has shown for this stop.
      if (k === stops.length - 1 && best.leg === i && best.stop === k && legs[i + 1]
          && legs[i + 1].mode !== "ride" && metersBetween(f, legEnd(i + 1)) <= LIMITS.ARRIVE_M) continue;
      // A later ride only counts once it's under way: its first stop is reached by the walk.
      if (k != null && (i === best.leg || k > 0)) return { leg: i, stop: k };
      // Off at the last stop and away from it: on the walk after it.
      if (i === best.leg && from === stops.length - 1 && k == null && legs[i + 1]) {
        onWalk = { leg: i + 1, stop: legs[i + 1].mode === "ride" ? 0 : -1 };
      }
    }
    return onWalk;
  }

  // Where the clock puts the rider: the last stop whose time has passed, on the latest ride
  // that has left.
  function timePosition(now) {
    let pos = null;
    legs.forEach((leg, i) => {
      if (leg.mode !== "ride") return;
      const stops = stopsOf(leg);
      if (now < stops[0].time) return;
      let k = 0;
      while (k + 1 < stops.length && stops[k + 1].time <= now) k++;
      pos = { leg: i, stop: k };
    });
    return pos;
  }

  // The ride the rider is on, or walking to (once off a ride, the next one).
  function currentRide() {
    if (best.arrived) return -1;
    const leg = legs[best.leg];
    if (leg.mode === "ride" && best.stop < stopsOf(leg).length - 1) return best.leg;
    return legs.findIndex((l, i) => i > best.leg && l.mode === "ride");
  }

  // Made it, missed it, or unsure, for that ride, once it's left.
  function boardingOf(r, now, source) {
    if (r < 0) return null;
    const stops = stopsOf(legs[r]);
    if (now < stops[0].time) return null;
    if (onBoard.has(r) || confirmed.has(r)) return "boarded";
    const fresh = lastFix && now - lastFix.t < LIMITS.FIX_AGE_S;
    if (fresh) {
      const fromStop = metersBetween(lastFix, stops[0]);
      let offLine = Infinity;
      for (let j = 0; j + 1 < stops.length; j++) offLine = Math.min(offLine, toSegment(lastFix, stops[j], stops[j + 1]));
      if (fromStop > LIMITS.MISSED_FAR_M && offLine > LIMITS.SNAP_M) missed.add(r);
      // Still at the stop well after it left. Only with live times: a bus running on its
      // timetable alone may simply be late, so that's a question, not "missed".
      const left = Math.max(stops[0].time, depMovedAt.get(r) ?? -Infinity);
      if (legs[r].live && fromStop <= LIMITS.SNAP_M && now - left >= LIMITS.MISSED_STAY_S
          && stops[1].time <= now) missed.add(r);
    }
    if (missed.has(r)) return "missed";
    // No fix yet and GPS hasn't had its minute (trip mode just started): not known yet.
    return fresh || source === "time" ? "unsure" : null;
  }

  function progress(now, source) {
    const r = currentRide();
    const leg = legs[best.leg], p = { leg: best.leg, stopIndex: -1, stopsLeft: null, nextStop: null,
      metersLeft: null, secondsLeft: null, source, boarding: boardingOf(r, now, source),
      boardingLeg: r < 0 ? null : r };
    if (leg.mode !== "ride") {
      p.phase = best.arrived ? "arrived" : "walking";
      if (lastFix && !best.arrived) p.metersLeft = Math.round(metersBetween(lastFix, legEnd(best.leg)));
      const next = nextRide(best.leg);
      if (next && !best.arrived) p.secondsLeft = Math.round(stopsOf(next)[0].time - now);
      return p;
    }
    const stops = stopsOf(leg), last = stops.length - 1, k = Math.max(0, best.stop);
    p.stopIndex = k; p.stopsLeft = last - k; p.nextStop = k < last ? { name: stops[k + 1].name } : null;
    p.phase = k === last ? "alighting"
      : k === 0 && now < stops[0].time ? "waiting"
      : k === last - 1 ? "approaching" : "riding";
    if (lastFix) p.metersLeft = Math.round(metersBetween(lastFix, stops[last]));
    p.secondsLeft = Math.round((p.phase === "waiting" ? stops[0].time : stops[last].time) - now);
    // A ride without its stops listed: the stops in between aren't known, so it's "riding"
    // until it's nearly there (not "get off at the next stop" from the start).
    if (!(leg.calls?.length >= 2) && (leg.stops ?? 1) > 1 && p.phase === "approaching") {
      const near = p.secondsLeft <= LIMITS.NEAR_S
        || (lastFix && now - lastFix.t < LIMITS.FIX_AGE_S && p.metersLeft <= LIMITS.NEAR_M);
      p.stopsLeft = null;
      if (!near) { p.phase = "riding"; p.nextStop = null; }
    }
    return p;
  }

  return {
    update({ fix, now }) {
      if (startedAt == null) startedAt = now;
      dep.forEach((t, i) => {
        const now0 = stopsOf(legs[i])[0].time;
        if (now0 !== t) { dep.set(i, now0); depMovedAt.set(i, now); }
      });
      const isNew = fix && !(lastFix && fix.t === lastFix.t && fix.lat === lastFix.lat && fix.lon === lastFix.lon);
      if (isNew && fix.accuracy <= LIMITS.ACCURACY_M && now - fix.t < LIMITS.FIX_AGE_S) {
        lastFix = fix;
        const pos = gpsPosition(fix, now);
        // A stop reached well before its time needs the fix before to agree.
        const early = pos && legs[pos.leg].mode === "ride" && pos.stop >= 1
          && now < stopsOf(legs[pos.leg])[pos.stop].time - LIMITS.EARLY_S;
        const agreed = !early || (lastRaw && rank(lastRaw) >= rank(pos));
        lastRaw = pos;
        // On board before the second stop: seen at the first, then along the line faster
        // than anyone walks.
        const r = currentRide();
        if (r >= 0) {
          const first = stopsOf(legs[r])[0], away = metersBetween(fix, first), seen = seenAtStop.get(r);
          if (away <= LIMITS.AT_STOP_M) seenAtStop.set(r, fix.t);
          else if (seen != null && pos?.leg === r && fix.t >= first.time - LIMITS.DEPART_SLACK_S
              && away / Math.max(1, fix.t - seen) >= LIMITS.RIDING_MPS) onBoard.add(r);
        }
        if (pos && agreed) {
          if (legs[pos.leg].mode === "ride" && pos.stop >= 1) onBoard.add(pos.leg);
          if (rank(pos) > rank(best)) best = pos;
        }
      }
      const since = now - (lastFix ? lastFix.t : startedAt);
      const source = since >= LIMITS.NO_FIX_S ? "time" : "gps";
      if (source === "time") {
        const pos = timePosition(now);
        if (pos && rank(pos) > rank(best)) best = pos;
      }
      return progress(now, source);
    },
    // The rider said Yes, they made it: carry on by time until GPS agrees.
    confirmBoarded(legIndex) {
      confirmed.add(legIndex); missed.delete(legIndex);
    },
  };
}
