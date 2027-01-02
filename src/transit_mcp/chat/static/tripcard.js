// Live trip mode's words and card rules, from the tracker's progress (tripfollow.js). No page
// access; app.js passes in its own route label and clock: h = { label, clock, isRail }.

const WALK_MPS = 1.25;
const inMin = (s) => (s < 60 ? "now" : `in ${Math.max(1, Math.round(s / 60))} min`);
const nextRideAfter = (legs, i) => legs.findIndex((l, j) => j > i && l.mode === "ride");
const vehicle = (leg, h) => (h.isRail(leg) ? "train" : leg.route_type === "ferry" ? "ferry" : "bus");

// The rider's own Back or Next: that step stays on screen until the trip is past both it and
// where the trip was when they tapped.
export const holdFor = (i, target) => ({ i, until: Math.max(i, target) });
export const released = (hold, target) => target > hold.until;

// One line: the next move.
export function liveLine(p, legs, h) {
  const leg = legs[p.leg];
  const r = leg?.mode === "ride" ? p.leg : nextRideAfter(legs, p.leg);
  const ride = r >= 0 ? legs[r] : null;
  switch (p.phase) {
    case "arrived": return "You've arrived.";
    case "walking": {
      const to = leg.to?.name;
      const how = leg.mode === "bike" || leg.mode === "bikeshare" ? (to ? `Bike to ${to}.` : "")
        : leg.mode === "drive" ? (to ? `Drive to ${to}.` : "")
        : p.metersLeft != null ? `${Math.max(1, Math.round(p.metersLeft / WALK_MPS / 60))} min walk.` : "";
      const leaves = ride && p.secondsLeft != null && p.secondsLeft >= 0
        ? `The ${h.label(ride)} leaves ${inMin(p.secondsLeft)}.` : "";
      return [how, leaves].filter(Boolean).join(" ");
    }
    case "waiting": return p.secondsLeft < 60 ? "Leaves now." : `Arrives in ${Math.max(1, Math.round(p.secondsLeft / 60))} min.`;
    case "riding":
      if (!p.nextStop) return `Get off at ${leg.alight.name}, around ${h.clock(leg.alight.expected)}.`;
      return `${p.stopsLeft === 1 ? "1 stop" : `${p.stopsLeft} stops`} to go. Next: ${p.nextStop.name}.`;
    case "approaching":
      return p.stopsLeft == null ? `Get off soon: ${p.nextStop.name}.` : `Get off at the next stop: ${p.nextStop.name}.`;
    case "alighting": {
      const next = nextRideAfter(legs, p.leg);
      return next < 0 ? "Get off here." : `Get off here. Then the ${h.label(legs[next])} at ${h.clock(legs[next].board.expected)}.`;
    }
  }
  return "";
}

// "Did you make the train?" when it isn't clear; an offer of a new trip once it's clear they
// didn't (they said No, GPS shows it, or the ride is cancelled). About the ride the tracker
// names (`boardingLeg`), so Yes and No answer for the right one.
export function askFor(p, legs, { answered, cancelled }, h) {
  const r = p.boardingLeg, ride = r == null ? null : legs[r];
  const out = { ask: null, leg: r, offer: "" };
  if (!ride || p.boarding === "boarded") return out;
  if (cancelled.has(ride.trip_id)) out.offer = `The ${h.label(ride)} is cancelled.`;
  else if (answered.get(r) === "no") out.offer = "Let's find the next way to go from here.";
  else if (p.boarding === "missed") out.offer = `You missed the ${h.label(ride)}.`;
  else if (p.boarding === "unsure" && answered.get(r) !== "yes") out.ask = `Did you make the ${vehicle(ride, h)}?`;
  return out;
}
