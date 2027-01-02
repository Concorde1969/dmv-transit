import { test } from "node:test";
import assert from "node:assert/strict";
import { askFor, holdFor, liveLine, released } from "../../src/transit_mcp/chat/static/tripcard.js";

const h = {
  label: (l) => l.route_short_name,
  clock: (t) => `T${t}`,
  isRail: (l) => l.route_type === "rail",
};
const bus = (n, extra = {}) => ({ mode: "ride", route_type: "bus", route_short_name: n, trip_id: `t${n}`,
  board: { name: "A", expected: 100 }, alight: { name: "B", expected: 200 }, ...extra });
const walk = { mode: "walk", to: { name: "A" } };
const legs = [walk, bus("70"), { mode: "walk", transfer: true, to: { name: "C" } }, bus("79", { route_type: "rail" })];
const P = (o) => ({ leg: 1, phase: "riding", stopIndex: 0, stopsLeft: null, nextStop: null, metersLeft: null,
  secondsLeft: null, boarding: null, boardingLeg: null, ...o });

test("back holds until the trip is past where it was when tapped", () => {
  const hold = holdFor(0, 3);                  // on step 3, tapped Back to step 0
  assert.deepEqual(hold, { i: 0, until: 3 });
  assert.equal(released(hold, 3), false);      // the tracker still says step 3: stay on 0
  assert.equal(released(hold, 4), true);
});

test("next ahead holds until the trip is past that step", () => {
  const hold = holdFor(2, 0);
  assert.equal(released(hold, 2), false);
  assert.equal(released(hold, 3), true);
});

test("walking lines", () => {
  assert.equal(liveLine(P({ leg: 0, phase: "walking", metersLeft: 300, secondsLeft: 540 }), legs, h), "4 min walk. The 70 leaves in 9 min.");
  assert.equal(liveLine(P({ leg: 0, phase: "walking", metersLeft: 300, secondsLeft: -30 }), legs, h), "4 min walk.");
  assert.equal(liveLine(P({ leg: 0, phase: "walking", secondsLeft: 30 }), legs, h), "The 70 leaves now.");
});

test("a bike or drive leg isn't called a walk", () => {
  const bike = [{ mode: "bike", to: { name: "Metro Center" } }, bus("70")];
  assert.equal(liveLine(P({ leg: 0, phase: "walking", metersLeft: 3000, secondsLeft: 720 }), bike, h), "Bike to Metro Center. The 70 leaves in 12 min.");
  const drive = [{ mode: "drive", to: { name: "Vienna" } }, bus("70")];
  assert.equal(liveLine(P({ leg: 0, phase: "walking", metersLeft: 9000, secondsLeft: 900 }), drive, h), "Drive to Vienna. The 70 leaves in 15 min.");
});

test("riding lines", () => {
  assert.equal(liveLine(P({ phase: "waiting", secondsLeft: 150 }), legs, h), "Arrives in 3 min.");
  assert.equal(liveLine(P({ phase: "waiting", secondsLeft: 20 }), legs, h), "Leaves now.");
  assert.equal(liveLine(P({ phase: "riding", stopsLeft: 3, nextStop: { name: "X" } }), legs, h), "3 stops to go. Next: X.");
  assert.equal(liveLine(P({ phase: "riding", stopsLeft: 2, nextStop: { name: "X" } }), legs, h), "2 stops to go. Next: X.");
  assert.equal(liveLine(P({ phase: "approaching", stopsLeft: 1, nextStop: { name: "B" } }), legs, h), "Get off at the next stop: B.");
  assert.equal(liveLine(P({ phase: "alighting" }), legs, h), "Get off here. Then the 79 at T100.");
  assert.equal(liveLine(P({ leg: 3, phase: "alighting" }), legs, h), "Get off here.");
  assert.equal(liveLine(P({ leg: 0, phase: "arrived" }), legs, h), "You've arrived.");
});

test("a ride without its stops listed", () => {
  assert.equal(liveLine(P({ phase: "riding" }), legs, h), "Get off at B, around T200.");
  assert.equal(liveLine(P({ phase: "approaching", nextStop: { name: "B" } }), legs, h), "Get off soon: B.");
});

test("the question is about the ride the tracker names", () => {
  const a = askFor(P({ leg: 3, phase: "riding", boarding: "unsure", boardingLeg: 3 }), legs, { answered: new Map([[1, "yes"]]), cancelled: new Set() }, h);
  assert.deepEqual(a, { ask: "Did you make the train?", leg: 3, offer: "" });
  const b = askFor(P({ phase: "waiting", boarding: "unsure", boardingLeg: 1 }), legs, { answered: new Map(), cancelled: new Set() }, h);
  assert.equal(b.ask, "Did you make the bus?"); assert.equal(b.leg, 1);
});

test("missed, no, cancelled, boarded", () => {
  const st = (m = new Map(), c = new Set()) => ({ answered: m, cancelled: c });
  assert.equal(askFor(P({ boarding: "missed", boardingLeg: 1 }), legs, st(), h).offer, "You missed the 70.");
  assert.equal(askFor(P({ boarding: "unsure", boardingLeg: 1 }), legs, st(new Map([[1, "no"]])), h).offer, "Let's find the next way to go from here.");
  assert.equal(askFor(P({ boarding: null, boardingLeg: 1 }), legs, st(new Map(), new Set(["t70"])), h).offer, "The 70 is cancelled.");
  assert.deepEqual(askFor(P({ boarding: "boarded", boardingLeg: 1 }), legs, st(), h), { ask: null, leg: 1, offer: "" });
  assert.deepEqual(askFor(P({ leg: 0, phase: "arrived", boardingLeg: null }), legs, st(), h), { ask: null, leg: null, offer: "" });
});
