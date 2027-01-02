// Live trip mode: where the rider is on their trip, from GPS and the ride's own times.
// No page access: app.js feeds it the trip's legs, each position fix and the time, and gets
// back which step the rider is on and what's next. The rider's location stays here.
//
// GPS leads while there's a trusted fix. With none for NO_FIX_S (tunnels, underground
// stations), progress goes by the ride's stop times (`calls`, from the planner, moved by
// live delays in app.js). Progress never moves backward, except by the rider's own Back.
//
// Once a ride has left, `boarding` says whether the rider made it: "boarded" (GPS moving
// along it, or they said Yes), "missed" (clearly not on it), or "unsure" (app.js asks "Did
// you make the train?"). It never decides on a new trip; app.js waits for the rider.

export const LIMITS = {
  ACCURACY_M: 75,      // a fix counts if it's this accurate or better
  FIX_AGE_S: 30,       // ... and younger than this
  SNAP_M: 250,         // on a ride: this close to its line of stops
  NO_FIX_S: 60,        // no trusted fix this long: go by time
  ARRIVE_M: 40,        // this close to a walk's end: arrived there
  AT_STOP_M: 100,      // on a ride: this close to a stop is at it (platforms are long)
  MISSED_FAR_M: 400,   // after it leaves: this far from the boarding stop, off the line
  MISSED_STAY_S: 180,  // ... or still at the stop this long after it left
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
  let lastFix = null, startedAt = null;
  const onBoard = new Set(), confirmed = new Set(), missed = new Set();   // by leg index

  const legEnd = (i) => {
    const leg = legs[i];
    if (leg.to?.lat != null) return leg.to;
    const next = legs[i + 1];
    return next?.mode === "ride" ? stopsOf(next)[0] : destination;
  };
  const nextRide = (i) => legs.slice(i + 1).find((l) => l.mode === "ride");

  // The last stop passed on a ride, from a fix: the nearest part of its line of stops at or
  // after `from`, if within SNAP_M; a stop counts once within AT_STOP_M of it.
  function snap(f, stops, from) {
    if (from >= stops.length - 1) {
      return metersBetween(f, stops[stops.length - 1]) <= LIMITS.AT_STOP_M ? stops.length - 1 : null;
    }
    let seg = -1, d = Infinity;
    for (let j = from; j < stops.length - 1; j++) {
      const dj = toSegment(f, stops[j], stops[j + 1]);
      if (dj < d) { d = dj; seg = j; }
    }
    if (d > LIMITS.SNAP_M) return null;
    return metersBetween(f, stops[seg + 1]) <= LIMITS.AT_STOP_M ? seg + 1 : seg;
  }

  // Where a trusted fix puts the rider, searching forward from where they've got to.
  function gpsPosition(f) {
    let onWalk = null;
    for (let i = best.leg; i < legs.length; i++) {
      const leg = legs[i];
      if (leg.mode !== "ride") {
        if (metersBetween(f, legEnd(i)) <= LIMITS.ARRIVE_M) {
          if (i === legs.length - 1) return { leg: i, stop: -1, arrived: true };
          return { leg: i + 1, stop: legs[i + 1].mode === "ride" ? 0 : -1 };
        }
        if (i === best.leg) onWalk = { leg: i, stop: -1 };
        continue;
      }
      const stops = stopsOf(leg), from = i === best.leg ? Math.max(0, best.stop) : 0;
      const k = snap(f, stops, from);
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

  // Made it, missed it, or unsure, for the ride the rider is on or walking to, once it's left.
  function boardingOf(now) {
    const r = legs[best.leg].mode === "ride" ? best.leg
      : best.arrived ? -1 : legs.findIndex((l, i) => i > best.leg && l.mode === "ride");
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
      if (fromStop <= LIMITS.SNAP_M && now - stops[0].time >= LIMITS.MISSED_STAY_S
          && stops[1].time <= now) missed.add(r);
    }
    return missed.has(r) ? "missed" : "unsure";
  }

  function progress(now, source) {
    const leg = legs[best.leg], p = { leg: best.leg, stopIndex: -1, stopsLeft: null, nextStop: null,
      metersLeft: null, secondsLeft: null, source, boarding: boardingOf(now) };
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
    return p;
  }

  return {
    update({ fix, now }) {
      if (startedAt == null) startedAt = now;
      if (fix && fix.accuracy <= LIMITS.ACCURACY_M && now - fix.t < LIMITS.FIX_AGE_S) {
        lastFix = fix;
        const pos = gpsPosition(fix);
        if (pos && legs[pos.leg].mode === "ride" && pos.stop >= 1) onBoard.add(pos.leg);
        if (pos && rank(pos) > rank(best)) best = pos;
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
    // The rider's own Back: start this leg again (the tracker moves on once they're past it).
    reset(legIndex) {
      best = { leg: legIndex, stop: legs[legIndex]?.mode === "ride" ? 0 : -1 };
    },
  };
}
