import { test } from "node:test";
import assert from "node:assert/strict";
import { createTracker, LIMITS } from "../../src/transit_mcp/chat/static/tripfollow.js";
import { at, closeTransfer, fix, loopRide, oneRide, transfer, T0 } from "./triphelp.mjs";

test("walking toward the stop counts down distance", () => {
  const { legs, destination } = oneRide();
  const p = createTracker(legs, destination).update({ fix: fix(at(-300), T0 - 300), now: T0 - 300 });
  assert.equal(p.leg, 0); assert.equal(p.phase, "walking"); assert.equal(p.source, "gps");
  assert.ok(Math.abs(p.metersLeft - 300) <= 5, `metersLeft ${p.metersLeft}`);
  assert.equal(p.secondsLeft, 300);                     // until the bus leaves
  assert.equal(p.boarding, null);
});

test("within 40 m of the stop: waiting", () => {
  const { legs, destination } = oneRide();
  const p = createTracker(legs, destination).update({ fix: fix(at(-30), T0 - 90), now: T0 - 90 });
  assert.equal(p.leg, 1); assert.equal(p.phase, "waiting"); assert.equal(p.secondsLeft, 90);
});

test("gps along the ride: riding with stops to go", () => {
  const { legs, destination } = oneRide();
  const p = createTracker(legs, destination).update({ fix: fix(at(1620), T0 + 250), now: T0 + 250 });
  assert.equal(p.leg, 1); assert.equal(p.phase, "riding");
  assert.equal(p.stopIndex, 2); assert.equal(p.stopsLeft, 2); assert.equal(p.nextStop.name, "Stop 3");
});

test("next stop is the alighting stop: approaching", () => {
  const { legs, destination } = oneRide();
  const p = createTracker(legs, destination).update({ fix: fix(at(2420), T0 + 370), now: T0 + 370 });
  assert.equal(p.phase, "approaching"); assert.equal(p.stopsLeft, 1); assert.equal(p.nextStop.name, "Stop 4");
});

test("at the alighting stop: alighting, then the next walk leg is walking", () => {
  const { legs, destination } = oneRide();
  const tr = createTracker(legs, destination);
  assert.equal(tr.update({ fix: fix(at(3190), T0 + 480), now: T0 + 480 }).phase, "alighting");
  const p = tr.update({ fix: fix(at(3200, 120), T0 + 540), now: T0 + 540 });
  assert.equal(p.leg, 2); assert.equal(p.phase, "walking");
  assert.ok(Math.abs(p.metersLeft - 180) <= 5);
});

test("underground: no fix for 60 s goes by time", () => {
  const { legs, destination } = oneRide();
  const tr = createTracker(legs, destination);
  tr.update({ fix: fix(at(810), T0 + 125), now: T0 + 125 });            // at stop 1
  const still = tr.update({ fix: null, now: T0 + 125 + LIMITS.NO_FIX_S - 1 });
  assert.equal(still.source, "gps"); assert.equal(still.stopIndex, 1);
  const p = tr.update({ fix: null, now: T0 + 370 });                    // past stop 3's time
  assert.equal(p.source, "time"); assert.equal(p.stopIndex, 3); assert.equal(p.phase, "approaching");
});

test("gps back never moves backward", () => {
  const { legs, destination } = oneRide();
  const tr = createTracker(legs, destination);
  tr.update({ fix: fix(at(0), T0 - 10), now: T0 - 10 });
  tr.update({ fix: null, now: T0 + 370 });                              // by time: stop 3
  const p = tr.update({ fix: fix(at(1600), T0 + 375), now: T0 + 375 });  // a fix near stop 2
  assert.equal(p.stopIndex, 3); assert.equal(p.source, "gps");
});

test("accuracy 75 m counts", () => {
  const { legs, destination } = oneRide();
  const rough = createTracker(legs, destination).update({ fix: fix(at(1620), T0 + 250, 75.1), now: T0 + 250 });
  assert.equal(rough.leg, 0);                                           // ignored: still walking
  const ok = createTracker(legs, destination).update({ fix: fix(at(1620), T0 + 250, 75), now: T0 + 250 });
  assert.equal(ok.stopIndex, 2);
});

test("30 s old fix is ignored", () => {
  const { legs, destination } = oneRide();
  const old = createTracker(legs, destination).update({ fix: fix(at(1620), T0 + 220), now: T0 + 250 });
  assert.equal(old.leg, 0);
  const fresh = createTracker(legs, destination).update({ fix: fix(at(1620), T0 + 221), now: T0 + 250 });
  assert.equal(fresh.stopIndex, 2);
});

test("ride without calls uses board and alight", () => {
  const { legs, destination } = oneRide({ calls: false });
  const tr = createTracker(legs, destination);
  tr.update({ fix: fix(at(0), T0 - 10), now: T0 - 10 });
  const on = tr.update({ fix: null, now: T0 + 100 });                 // by time: on board, 4 stops
  assert.equal(on.phase, "riding"); assert.equal(on.nextStop, null); assert.equal(on.stopsLeft, null);
  const near = tr.update({ fix: null, now: T0 + 370 });               // under 2 min from getting off
  assert.equal(near.phase, "approaching"); assert.equal(near.nextStop.name, "Stop 4");
  const p = tr.update({ fix: null, now: T0 + 480 });
  assert.equal(p.phase, "alighting"); assert.equal(p.nextStop, null);
});

test("a transfer: off the first ride, walk, then the second", () => {
  const { legs, destination } = transfer();
  const tr = createTracker(legs, destination);
  assert.equal(tr.update({ fix: fix(at(1600), T0 + 240), now: T0 + 240 }).phase, "alighting");
  const w = tr.update({ fix: fix(at(1600, 150), T0 + 300), now: T0 + 300 });
  assert.equal(w.leg, 2); assert.equal(w.phase, "walking"); assert.equal(w.secondsLeft, 300);
  const b = tr.update({ fix: fix(at(1600, 280), T0 + 360), now: T0 + 360 });
  assert.equal(b.leg, 3); assert.equal(b.phase, "waiting");
});

test("arrived at the destination", () => {
  const { legs, destination } = oneRide();
  const tr = createTracker(legs, destination);
  tr.update({ fix: fix(at(3200), T0 + 480), now: T0 + 480 });
  tr.update({ fix: fix(at(3200, 120), T0 + 540), now: T0 + 540 });
  const p = tr.update({ fix: fix(at(3200, 280), T0 + 700), now: T0 + 700 });
  assert.equal(p.leg, 2); assert.equal(p.phase, "arrived");
});

// -- made it, missed it, or ask -------------------------------------------------------------

test("before it leaves: no boarding status", () => {
  const { legs, destination } = oneRide();
  const p = createTracker(legs, destination).update({ fix: fix(at(10), T0 - 60), now: T0 - 60 });
  assert.equal(p.phase, "waiting"); assert.equal(p.boarding, null);
});

test("moving along the ride after it leaves: boarded", () => {
  const { legs, destination } = oneRide();
  const tr = createTracker(legs, destination);
  tr.update({ fix: fix(at(0), T0 - 10), now: T0 - 10 });
  const p = tr.update({ fix: fix(at(810), T0 + 125), now: T0 + 125 });
  assert.equal(p.boarding, "boarded"); assert.equal(p.stopIndex, 1);
});

test("far from the stop after it leaves: missed", () => {
  const { legs, destination } = oneRide();
  const p = createTracker(legs, destination).update({ fix: fix(at(0, 600), T0 + 30), now: T0 + 30 });
  assert.equal(p.boarding, "missed");
});

test("still at the stop 3 min after, next stop passed: missed", () => {
  const { legs, destination } = oneRide();
  const tr = createTracker(legs, destination);
  tr.update({ fix: fix(at(10), T0 - 60), now: T0 - 60 });
  assert.equal(tr.update({ fix: fix(at(10), T0 + 170), now: T0 + 170 }).boarding, "unsure");
  assert.equal(tr.update({ fix: fix(at(10), T0 + 200), now: T0 + 200 }).boarding, "missed");
});

test("missed stays missed when GPS drops", () => {
  const { legs, destination } = oneRide();
  const tr = createTracker(legs, destination);
  tr.update({ fix: fix(at(0, 600), T0 + 30), now: T0 + 30 });
  assert.equal(tr.update({ fix: null, now: T0 + 200 }).boarding, "missed");
});

test("underground at departure asks", () => {
  const { legs, destination } = oneRide();
  const tr = createTracker(legs, destination);
  tr.update({ fix: fix(at(0), T0 - 30), now: T0 - 30 });
  const p = tr.update({ fix: null, now: T0 + 40 });
  assert.equal(p.source, "time"); assert.equal(p.boarding, "unsure");
});

test("early bus while at the stop asks", () => {
  const { legs, destination } = oneRide();
  const tr = createTracker(legs, destination);
  tr.update({ fix: fix(at(10), T0 - 120), now: T0 - 120 });
  const ride = legs[1];                          // the live refresh moves it 90 s earlier
  ride.calls.forEach((c) => { c.time -= 90; });
  ride.board.expected -= 90; ride.alight.expected -= 90;
  const p = tr.update({ fix: fix(at(10), T0 - 60), now: T0 - 60 });
  assert.equal(p.boarding, "unsure");
});

test("yes makes it boarded and it goes on by time", () => {
  const { legs, destination } = oneRide();
  const tr = createTracker(legs, destination);
  tr.update({ fix: fix(at(0), T0 - 30), now: T0 - 30 });
  assert.equal(tr.update({ fix: null, now: T0 + 40 }).boarding, "unsure");
  tr.confirmBoarded(1);
  const p = tr.update({ fix: null, now: T0 + 250 });
  assert.equal(p.boarding, "boarded"); assert.equal(p.stopIndex, 2);
});

test("on the second ride, the first ride's status is gone", () => {
  const { legs, destination } = transfer();
  const tr = createTracker(legs, destination);
  tr.update({ fix: fix(at(0), T0 - 10), now: T0 - 10 });
  tr.update({ fix: fix(at(800), T0 + 120), now: T0 + 120 });              // boarded the RD
  tr.update({ fix: fix(at(1600), T0 + 240), now: T0 + 240 });
  const w = tr.update({ fix: fix(at(1600, 150), T0 + 300), now: T0 + 300 });
  assert.equal(w.leg, 2); assert.equal(w.boarding, null);                 // the OR hasn't left
});

// -- one bad fix, loops, close stops, transfers across the street (final review) --------------

test("waiting at a stop with close stops: one fix toward the next stop doesn't board", () => {
  const { legs, destination } = oneRide({ spacing: 150 });
  const tr = createTracker(legs, destination);
  tr.update({ fix: fix(at(0), T0 - 90), now: T0 - 90 });
  const p = tr.update({ fix: fix(at(55), T0 - 60, 30), now: T0 - 60 });
  assert.equal(p.phase, "waiting"); assert.equal(p.stopIndex, 0);
  const later = tr.update({ fix: fix(at(0), T0 + 420), now: T0 + 420 });   // still there, 7 min on
  assert.notEqual(later.boarding, "boarded");
});

test("one fix a stop early doesn't say get off", () => {
  const { legs, destination } = oneRide({ spacing: 200 });
  const tr = createTracker(legs, destination);
  tr.update({ fix: fix(at(0), T0 - 10), now: T0 - 10 });
  tr.update({ fix: fix(at(600), T0 + 362), now: T0 + 362 });              // at stop 3
  const p = tr.update({ fix: fix(at(710), T0 + 370, 40), now: T0 + 370 }); // one fix 110 m ahead
  assert.equal(p.phase, "approaching");
  const q = tr.update({ fix: fix(at(795), T0 + 375), now: T0 + 375 });    // a second fix agrees
  assert.equal(q.phase, "alighting");
});

test("the same fix fed twice doesn't count as two", () => {
  const { legs, destination } = oneRide({ spacing: 200 });
  const tr = createTracker(legs, destination);
  tr.update({ fix: fix(at(0), T0 - 10), now: T0 - 10 });
  tr.update({ fix: fix(at(600), T0 + 362), now: T0 + 362 });
  const f = fix(at(710), T0 + 370, 40);
  tr.update({ fix: f, now: T0 + 370 });
  assert.equal(tr.update({ fix: f, now: T0 + 372 }).phase, "approaching");
});

test("a loop route: a fix near the way back doesn't skip ahead", () => {
  const { legs, destination } = loopRide();
  const tr = createTracker(legs, destination);
  tr.update({ fix: fix(at(0), T0 - 10), now: T0 - 10 });
  const p = tr.update({ fix: fix(at(300, 80), T0 + 130), now: T0 + 130 });
  assert.equal(p.leg, 1); assert.ok(p.stopIndex <= 1, `stopIndex ${p.stopIndex}`);
  const q = tr.update({ fix: fix(at(310, 0), T0 + 135), now: T0 + 135 });
  assert.equal(q.phase, "riding"); assert.equal(q.stopIndex, 1);
});

test("a transfer across the street: on to the next ride, and it asks about that one", () => {
  const { legs, destination } = closeTransfer();
  const tr = createTracker(legs, destination);
  tr.update({ fix: fix(at(0), T0 - 10), now: T0 - 10 });
  tr.update({ fix: fix(at(800), T0 + 120), now: T0 + 120 });
  assert.equal(tr.update({ fix: fix(at(1600), T0 + 240), now: T0 + 240 }).phase, "alighting");
  const w = tr.update({ fix: fix(at(1600, 50), T0 + 300), now: T0 + 300 });   // at the next stop
  assert.equal(w.leg, 3); assert.equal(w.phase, "waiting");
  const gone = tr.update({ fix: fix(at(1600), T0 + 900), now: T0 + 900 });     // back where they got off, the 79 long gone
  assert.equal(gone.boardingLeg, 3); assert.notEqual(gone.boarding, "boarded");
});

test("standing where you got off after the connection left: the status is about the next ride", () => {
  const { legs, destination } = closeTransfer();
  const tr = createTracker(legs, destination);
  tr.update({ fix: fix(at(0), T0 - 10), now: T0 - 10 });
  tr.update({ fix: fix(at(800), T0 + 120), now: T0 + 120 });
  tr.update({ fix: fix(at(1600), T0 + 240), now: T0 + 240 });
  const p = tr.update({ fix: fix(at(1600), T0 + 900), now: T0 + 900 });        // never crossed
  assert.equal(p.boardingLeg, 3); assert.equal(p.boarding, "missed");
});

test("a bus moved 4 min earlier while you wait: asks first, missed only 3 min later", () => {
  const { legs, destination } = oneRide();
  const tr = createTracker(legs, destination);
  tr.update({ fix: fix(at(10), T0 - 300), now: T0 - 300 });
  const ride = legs[1];
  ride.calls.forEach((c) => { c.time -= 240; });
  ride.board.expected -= 240; ride.alight.expected -= 240;
  assert.equal(tr.update({ fix: fix(at(10), T0 - 60), now: T0 - 60 }).boarding, "unsure");
  assert.equal(tr.update({ fix: fix(at(10), T0 + 130), now: T0 + 130 }).boarding, "missed");
});

test("a bus without live times, still waiting after it was due: asks, never says missed", () => {
  const { legs, destination } = oneRide({ live: false });
  const tr = createTracker(legs, destination);
  tr.update({ fix: fix(at(10), T0 - 60), now: T0 - 60 });
  assert.equal(tr.update({ fix: fix(at(10), T0 + 400), now: T0 + 400 }).boarding, "unsure");
});

test("boardingLeg names the ride the status is about", () => {
  const { legs, destination } = oneRide();
  const tr = createTracker(legs, destination);
  assert.equal(tr.update({ fix: fix(at(-300), T0 - 300), now: T0 - 300 }).boardingLeg, 1);
});

test("started mid-ride with no fix yet: no question until GPS has had a minute", () => {
  const { legs, destination } = oneRide();
  const tr = createTracker(legs, destination);
  assert.equal(tr.update({ fix: null, now: T0 + 130 }).boarding, null);
  assert.equal(tr.update({ fix: fix(at(810), T0 + 135), now: T0 + 135 }).boarding, "boarded");
  const tr2 = createTracker(legs, destination);
  tr2.update({ fix: null, now: T0 + 130 });
  assert.equal(tr2.update({ fix: null, now: T0 + 190 }).boarding, "unsure");      // underground
});

test("getting off right by where you're going still says get off here first", () => {
  const { legs } = oneRide();
  const tr = createTracker(legs, at(3200, 30));                       // 30 m from the last stop
  tr.update({ fix: fix(at(0), T0 - 10), now: T0 - 10 });
  assert.equal(tr.update({ fix: fix(at(3200), T0 + 480), now: T0 + 480 }).phase, "alighting");
  assert.equal(tr.update({ fix: fix(at(3200, 25), T0 + 500), now: T0 + 500 }).phase, "arrived");
});

test("a transfer across the street still says get off here first", () => {
  const { legs, destination } = closeTransfer();
  legs[2].to = { name: "B0", ...at(1600, 30) }; legs[3].calls[0] = { ...legs[3].calls[0], ...at(1600, 30) };
  const tr = createTracker(legs, destination);
  tr.update({ fix: fix(at(0), T0 - 10), now: T0 - 10 });
  tr.update({ fix: fix(at(800), T0 + 120), now: T0 + 120 });
  assert.equal(tr.update({ fix: fix(at(1600), T0 + 240), now: T0 + 240 }).phase, "alighting");
  assert.equal(tr.update({ fix: fix(at(1600, 5), T0 + 250), now: T0 + 250 }).leg, 3);
});

test("a fix at a later walk's end before the ride could be there doesn't skip ahead", () => {
  const { legs, destination } = oneRide();
  const tr = createTracker(legs, destination);
  const p = tr.update({ fix: fix(destination, T0 - 120), now: T0 - 120 });   // the bus hasn't left
  assert.equal(p.leg, 0); assert.equal(p.phase, "walking");
  const { legs: l2, destination: d2 } = transfer();
  const tr2 = createTracker(l2, d2);
  assert.equal(tr2.update({ fix: fix(at(1600, 300), T0 - 60), now: T0 - 60 }).leg, 0);   // the transfer stop
});

test("seen at the stop, then down the line faster than walking: on board, no question", () => {
  const { legs, destination } = oneRide();
  const tr = createTracker(legs, destination);
  tr.update({ fix: fix(at(0), T0 - 90), now: T0 - 90 });
  const p = tr.update({ fix: fix(at(370), T0 + 20), now: T0 + 20 });   // 370 m in 110 s
  assert.equal(p.boarding, "boarded");
});

test("seen at the stop, then down the line at walking pace: still asks", () => {
  const { legs, destination } = oneRide();
  const tr = createTracker(legs, destination);
  tr.update({ fix: fix(at(0), T0 - 10), now: T0 - 10 });
  assert.equal(tr.update({ fix: fix(at(160), T0 + 110), now: T0 + 110 }).boarding, "unsure");   // 1.3 m/s
});
