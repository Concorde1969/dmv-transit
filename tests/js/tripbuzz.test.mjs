import { test } from "node:test";
import assert from "node:assert/strict";
import { buzzFor, BUZZ } from "../../src/transit_mcp/chat/static/tripbuzz.js";

const p = (leg, phase, boarding = null) => ({ leg, phase, boarding });

test("approaching buzzes once per ride", () => {
  const seen = new Set();
  assert.deepEqual(buzzFor(p(1, "approaching"), seen), [200, 100, 200]);
  assert.equal(buzzFor(p(1, "approaching"), seen), null);
  assert.deepEqual(buzzFor(p(3, "approaching"), seen), [200, 100, 200]);   // the next ride
});

test("alighting buzzes once per ride", () => {
  const seen = new Set();
  assert.deepEqual(buzzFor(p(1, "alighting"), seen), [400, 150, 400]);
  assert.equal(buzzFor(p(1, "alighting"), seen), null);
});

test("the question buzzes once", () => {
  const seen = new Set();
  assert.deepEqual(buzzFor(p(1, "waiting", "unsure"), seen), [200]);
  assert.equal(buzzFor(p(1, "riding", "unsure"), seen), null);
});

test("riding, walking and waiting never buzz", () => {
  const seen = new Set();
  for (const phase of ["riding", "walking", "waiting", "arrived"]) assert.equal(buzzFor(p(1, phase), seen), null);
  assert.equal(buzzFor(p(1, "riding", "boarded"), seen), null);
  assert.equal(buzzFor(p(1, "riding", "missed"), seen), null);
});

test("manual back holds and no repeat buzz", () => {
  const seen = new Set();
  buzzFor(p(1, "approaching"), seen);
  buzzFor(p(1, "alighting"), seen);
  // the rider taps Back and the tracker replays this ride
  assert.equal(buzzFor(p(1, "approaching"), seen), null);
  assert.equal(buzzFor(p(1, "alighting"), seen), null);
});

test("the patterns", () => {
  assert.deepEqual(BUZZ, { approaching: [200, 100, 200], alighting: [400, 150, 400], ask: [200] });
});

test("the get-off buzzes still come while the question is unanswered", () => {
  const seen = new Set();
  assert.deepEqual(buzzFor(p(1, "riding", "unsure"), seen), [200]);
  assert.deepEqual(buzzFor(p(1, "approaching", "unsure"), seen), [200, 100, 200]);
  assert.deepEqual(buzzFor(p(1, "alighting", "unsure"), seen), [400, 150, 400]);
  assert.equal(buzzFor(p(1, "alighting", "unsure"), seen), null);
});
