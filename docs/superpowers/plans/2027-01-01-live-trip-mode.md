# Live Trip Mode Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Trip mode follows the rider live. It shows where they are, moves to the right step
by itself, and says the next move. It buzzes to get off or transfer, and asks "Did you make
the train?" when unsure.

**Architecture:**
- The planner adds every stop of each ride, with its time, to ride legs (`calls`).
- A pure tracker module (`static/tripfollow.js`) turns legs, a GPS fix and the clock into
  progress and a boarding status.
- `app.js` trip mode runs the tracker on each fix and every 5 s. It drives the step card, the
  live line, the buzzes, the question card, the camera and a screen wake lock.

**Tech Stack:**
- Python 3 (planner, pytest).
- Vanilla ES modules in the browser, tested with `node --test` (Node 22, module syntax
  detection).
- MapLibre GL.

**Spec:** `docs/superpowers/specs/2027-01-01-live-trip-mode-design.md`

## Global Constraints

- The rider's location never leaves the phone: no new request carries coordinates. `/api/trip/live` sends only agency, stop_id, trip_id and the scheduled time, as today.
- Routes, stops and times come only from GTFS and the agencies' live feeds, as today.
- The copy never hedges: no "may be inaccurate", and no "confirm with the agency".
- It buzzes only at `approaching`, at `alighting` (once each per ride) and when the "Did you make the …?" question appears.
- Rough fixes are ignored. Progress never moves backward except by the rider's own Back.
- The app never plans a new trip on its own. It waits for **No** or a tap on **Find a new trip**.
- `navigator.permissions.query` never gates the location watch (it reports "prompt" in the Android app).
- Reduced motion: no camera animation when `reduceMotion` (existing in app.js) is true.
- Thresholds, exactly: accuracy ≤ 75 m; fix age < 30 s; snap to a stop within 250 m; no trusted fix for 60 s means go by time; within 40 m of a walk's end counts as arrived; missed when > 400 m from the boarding stop and off the ride's path, or still at the stop 180 s after it left with the next stop's time passed.
- Buzz patterns: approaching `[200, 100, 200]`, alighting `[400, 150, 400]`, question `[200]`.
- Live refresh every 30 s while visible (the existing `refreshLive` timer). The tracker runs every 5 s by the clock.

## Review Focus

1. **Android app, location allowed but the query says "prompt":** the dot and the tracking
   start anyway. Covered by Task 4's phone check (it must run in the Android app, not only in
   Chrome).
2. **A bus running early:** the rider is at the stop, and the live refresh moves its time
   earlier so that it has "left". The answer must be `unsure` (asks), never `missed`. Test
   `early bus while at the stop asks` in Task 3.
3. **A fix with accuracy exactly 75 m, or one 30 s old:** 75 m counts, 30 s does not. Tests
   `accuracy 75 m counts` and `30 s old fix is ignored` in Task 2.
4. **The rider taps Back on a ride they're already on:** the card stays on that step until
   the tracker moves past the next step, with no buzz on replay. Test `manual back holds and
   no repeat buzz` in Task 4, as a unit test of `buzzFor` dedupe.
5. **A ride without `calls`** (an older cached plan, or an agency feed with missing stops):
   the tracker falls back to board and alight only, and nothing throws. Test `ride without
   calls uses board and alight` in Task 2.

---

### Task 1: Stops along each ride (`calls`)

**Files:**
- Modify: `src/transit_mcp/planning/live.py` (`_ride_leg`, around line 1444)
- Test: `tests/test_live_planner.py`, `tests/test_mcp_tools.py`

**Interfaces:**
- Produces: each ride leg gains `calls: list[{"name": str, "lat": float, "lon": float, "time": int}]`, boarding stop first and alighting stop last.
  - `calls[0].time == board.expected` and `calls[-1].time == alight.expected`.
  - The stops in between use their scheduled arrival plus `ride.dep_eff - ride.dep`.
  - Stops without coordinates are left out.
- `brief_option` (MCP output) is unchanged and must not include `calls`.

- [ ] **Step 1: Write the failing tests**

In `tests/test_live_planner.py`:
```python
def test_ride_lists_its_stops_with_times(net):
    _trip(net, "bus", "t1", "R1", "WK", [("A", "08:06:00"), ("B", "08:15:00"), ("C", "08:20:00")])
    ride = plan(net, END_DIRECT)["options"][0]["legs"][1]
    assert [c["name"] for c in ride["calls"]] == ["Stop A", "Stop B", "Stop C"]
    assert ride["calls"][0]["time"] == ride["board"]["expected"]
    assert ride["calls"][-1]["time"] == ride["alight"]["expected"]
    assert ride["calls"][1]["time"] - ride["calls"][0]["time"] == 9 * 60

def test_ride_stops_move_with_the_live_delay(net):
    _trip(net, "bus", "t1", "R1", "WK", [("A", "08:06:00"), ("B", "08:15:00"), ("C", "08:20:00")])
    rt = FakeRealtime({("bus", "A"): {"t1": {"dep_s": 8 * 3600 + 9 * 60, "delay": 180,
                                              "live": True, "cancelled": False}}})
    ride = plan(net, END_DIRECT, realtime=rt, agencies=AGENCIES)["options"][0]["legs"][1]
    assert ride["calls"][1]["time"] - ride["calls"][0]["time"] == 9 * 60   # shifted together
    assert ride["calls"][0]["time"] == ride["board"]["expected"]
```
In `tests/test_mcp_tools.py`: `test_plan_trip_output_has_no_stop_lists`, which asserts
`"calls"` does not appear in `json.dumps(result)` for a planned trip. Use the file's existing
plan_trip fixture.

- [ ] **Step 2: Run them to verify they fail**

Run: `.venv/Scripts/python -m pytest tests/test_live_planner.py -k "lists_its_stops or move_with_the_live" tests/test_mcp_tools.py -k no_stop_lists -q -p no:logging`
Expected: the two planner tests FAIL with `KeyError: 'calls'`. The MCP test passes already and
guards against a regression.

- [ ] **Step 3: Build `calls` in `_ride_leg` from the existing `calls` and `stops` lists**

- [ ] **Step 4: Run the planner, timed, trip API and MCP tests**

Run: `.venv/Scripts/python -m pytest tests/test_live_planner.py tests/test_timed.py tests/test_trip_api.py tests/test_mcp_tools.py -q -p no:logging`
Expected: all pass.

- [ ] **Step 5: Commit**

`git commit -m "Ride legs list their stops with times (calls), for live trip mode"`

---

### Task 2: The tracker: where the rider is

**Files:**
- Create: `src/transit_mcp/chat/static/tripfollow.js`
- Test: `tests/js/tripfollow.test.mjs`

**Interfaces:**
- Consumes: option legs as the API returns them. Walks have `to` only, or `from` only for
  the last one. Rides have `board`, `alight`, `calls` (Task 1), `route_type` and `mode`.
- Produces:
  - `export const LIMITS`, holding the Global Constraints thresholds.
  - `export function createTracker(legs, destination /* {lat, lon} */)`, which returns
    `{ update({ fix, now }) -> Progress, confirmBoarded(legIndex), reset(legIndex) }`.
    - `fix` is `{lat, lon, accuracy, t}` or `null`. `t` and `now` are epoch seconds.
  - `Progress`: `{ leg, phase, stopIndex, stopsLeft, nextStop, metersLeft, secondsLeft, source, boarding }`.
    - `leg` is the index into `legs`.
    - `phase` is one of `"walking" | "waiting" | "riding" | "approaching" | "alighting" | "arrived"`.
    - `stopIndex` is the index in `calls` of the last stop passed, or -1.
    - `nextStop` is `{name}` or `null`.
    - `source` is `"gps" | "time"`.
    - `boarding` is `null`. Task 3 fills it.
  - `export function metersBetween(a, b)`, the same formula as app.js. app.js can import it
    later; not required.

- [ ] **Step 1: Write the failing tests** (in `node:test`, with `assert/strict`)

- `walking toward the stop counts down distance`: a fix 300 m from the first walk's end
  gives `{leg: 0, phase: "walking"}` and `metersLeft` 300 ± 5.
- `within 40 m of the stop: waiting`, before the ride's `board.expected`.
- `gps along the ride: riding with stops to go`:
  - On a five-stop ride, a fix 20 m from stop 2 gives `phase: "riding"`, `stopIndex: 2`,
    `stopsLeft: 2` and `nextStop.name` of stop 3.
- `next stop is the alighting stop: approaching`.
- `at the alighting stop: alighting`, then the next walk leg is `walking`.
- `underground: no fix for 60 s goes by time`:
  - After GPS at stop 1, there are no fixes. `now` moves past stop 3's time, giving
    `source: "time"` and `stopIndex: 3`.
  - At 59 s without a fix, the source is still `"gps"`.
- `gps back never moves backward`: after time reaches stop 3, a trusted fix near stop 2
  leaves `stopIndex` at 3.
- `accuracy 75 m counts`: a fix with `accuracy: 75` moves progress. One with `75.1` does not.
- `30 s old fix is ignored`: `t = now - 30` does not count, and `now - 29` does.
- `ride without calls uses board and alight`: with `calls` removed, the ride goes
  `riding → alighting` by time and nothing throws.
- `arrived at the destination`: within 40 m of `destination` on the last walk gives
  `phase: "arrived"`.

- [ ] **Step 2: Run them to verify they fail**

Run: `node --test tests/js/`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement `createTracker`**

- Keep `best = {leg, stopIndex}` as the furthest point reached.
- On a trusted fix:
  - walk legs: compare the distance to the leg's end with `ARRIVE_M`;
  - ride legs: snap to the nearest call within `SNAP_M`, searching from `best.stopIndex`
    forward.
- Go by time when `now - lastTrustedFixT ≥ NO_FIX_S`: the last call whose `time ≤ now`.
- Take the later of the GPS and time positions only when the source is time. GPS leads when
  trusted, and neither moves `best` backward.
- `reset(legIndex)` sets `best` to the start of that leg (the rider's Back).

- [ ] **Step 4: Run the tests to verify they pass**

Run: `node --test tests/js/`
Expected: all pass.

- [ ] **Step 5: Commit**

`git commit -m "Trip tracker: where the rider is from GPS and the ride's times"`

---

### Task 3: The tracker: made it, missed it, or unsure

**Files:**
- Modify: `src/transit_mcp/chat/static/tripfollow.js`
- Test: `tests/js/tripfollow.test.mjs`

**Interfaces:**
- Produces: `Progress.boarding` is set to `"boarded" | "missed" | "unsure"` once `now` has passed the current ride's `board.expected`, while the rider has not reached it as `riding`. Otherwise it's `null`.
  - `confirmBoarded(legIndex)` makes that ride `"boarded"` and progress goes on by time until
    GPS agrees.
- Rule, exactly as the spec:
  - `boarded`: trusted fixes are moving along the ride past the boarding stop. That means
    snapped to a call with index ≥ 1.
  - `missed`: either of
    - a trusted fix under 30 s old is more than 400 m from the boarding stop and more than
      250 m from every call;
    - the rider is within 250 m of the boarding stop with a trusted fix, 180 s after
      `board.expected`, and `calls[1].time` has passed.
  - `unsure`: anything else.

- [ ] **Step 1: Write the failing tests**

- `moving along the ride after it leaves: boarded`.
- `far from the stop after it leaves: missed`: a trusted fix 600 m away, not near any call.
- `still at the stop 3 min after, next stop passed: missed`.
- `underground at departure asks`: no trusted fix for 60 s around `board.expected`, giving
  `unsure`.
- `early bus while at the stop asks`:
  - The rider is at the stop with a trusted fix and `board.expected` was just moved 90 s
    earlier.
  - Result: `unsure`, not `missed`, because 180 s haven't passed.
- `yes makes it boarded and it goes on by time`:
  - After `confirmBoarded(leg)`, `boarding` is `"boarded"`.
  - With no fixes, `stopIndex` follows the calls' times.

- [ ] **Step 2: Run them to verify they fail**

Run: `node --test tests/js/`
Expected: the new tests FAIL.

- [ ] **Step 3: Add the boarding status to `update`**

- [ ] **Step 4: Run all the tracker tests to verify they pass**

Run: `node --test tests/js/`
Expected: all pass.

- [ ] **Step 5: Commit**

`git commit -m "Trip tracker: made it, missed it, or ask"`

---

### Task 4: Trip mode follows the rider

**Files:**
- Modify: `src/transit_mcp/chat/static/app.js`:
  - `startJourney`, `showStep`, `endJourney` and `watchMe`/`stopWatch` (about lines 2347–2445);
  - `refreshLive` (about line 2049).
- Modify: `src/transit_mcp/chat/static/index.html`:
  - a `jn-live` line in `#journeyBody`'s template;
  - the question block `#journeyAsk`, with buttons `#journeyYes` and `#journeyNo`;
  - the `#journeyNew` button;
  - the `#followMe` map button.
- Modify: `src/transit_mcp/chat/static/app.css`: `.jn-live`, `.jn-ask` (two large buttons, at least 48 px tall), `#followMe`.
- Create: `src/transit_mcp/chat/static/tripbuzz.js`: `export function buzzFor(progress, seen /* Set */) -> number[] | null`.
- Test: `tests/js/tripbuzz.test.mjs`.

**Interfaces:**
- Consumes: `createTracker`, `Progress` (Tasks 2–3), and the existing `replan(reason, here)`, `tripSteps(opt)`, `isRail(leg)`, `routeLabel(leg)`, `clock(t)` and `reduceMotion`.
- Produces:
  - `buzzFor` returns a pattern the first time a `(leg, kind)` pair is seen, where `kind` is
    `approaching`, `alighting` or `ask`. Otherwise it returns `null`.
  - app.js calls `navigator.vibrate?.(pattern)`.

- [ ] **Step 1: Write the failing tests for `buzzFor`**

- `approaching buzzes once per ride`: returns `[200, 100, 200]` once, then `null`.
- `alighting buzzes once per ride` with `[400, 150, 400]`.
- `the question buzzes once` with `[200]` for `boarding: "unsure"`.
- `riding never buzzes`.
- `manual back holds and no repeat buzz`: replaying `approaching` for a leg already in `seen`
  returns `null`.

- [ ] **Step 2: Run them to verify they fail**

Run: `node --test tests/js/`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement `buzzFor`, then wire trip mode in app.js**

- `startJourney`:
  - Create the tracker with `createTracker(opt.legs, state.plan.destination)` and a new `seen` set.
  - Call `watchPosition` directly, without `navigator.permissions.query`, using
    `{enableHighAccuracy: true, maximumAge: 5000, timeout: 20000}`.
  - Set a 5 s interval and request `navigator.wakeLock.request("screen")`. Request it again on
    `visibilitychange` while `journey.on`.
- Each fix and tick calls `follow(progress)`:
  - Step: the step whose `leg` equals `progress.leg`. `"arrived"` is the last step.
  - A manual Back or Next sets `journey.hold = stepIndex`, which stays until the tracker's
    step is past it. Back also calls `tracker.reset(leg)`.
  - The live line (`.jn-live`) text by phase:
    - walking: "{n} min walk. The {route} leaves in {m} min."
    - waiting: "Arrives in {m} min." ("Leaves now." under a minute).
    - riding: "{n} stops to go. Next: {stop}." (1 stop: "1 stop to go. Next: {stop}.")
    - approaching: "Get off at the next stop: {stop}."
    - alighting, for the last ride: "Get off here."
    - alighting, at a transfer: "Get off here. Then {the next step's title} at {clock}."
    - arrived: "You've arrived."
  - `boarding` cases:
    - `"unsure"`: show `#journeyAsk`, "Did you make the {train|bus|ferry}?", with the word
      from `isRail` and `route_type`.
      - **Yes** calls `tracker.confirmBoarded(leg)` and hides it.
      - **No** shows `#journeyNew`.
    - `"missed"`: show `#journeyNew` with "You missed the {route}." and no question.
    - `#journeyNew` calls `replan("missed", journey.lastFix)` and ends trip mode.
  - Camera: `easeTo` the fix unless the rider panned (`dragstart` sets `journey.free`).
    `#followMe` clears `journey.free`. It uses `duration: 0` when `reduceMotion`.
- `refreshLive` while `journey.on`: shift each ride's `calls[].time` by the same `shift` it
  applies to `board` and `alight`. A `cancelled` ride the rider hasn't boarded shows
  `#journeyNew` with "The {route} is cancelled."
- `endJourney`: clear the watch, the interval and the wake lock.

- [ ] **Step 4: Run the checks**

Run:
- `node --test tests/js/`
- `node --check src/transit_mcp/chat/static/app.js`
- `node --check src/transit_mcp/chat/static/tripfollow.js`
- `node --check src/transit_mcp/chat/static/tripbuzz.js`
- `.venv/Scripts/python -m pytest -q -p no:logging -o faulthandler_timeout=600`

Expected: all pass.

- [ ] **Step 5: Check it on the phone, in the Android app and in Chrome**

- Plan a real Metro trip with a transfer on the local server, and open trip mode.
- Over Chrome's debugging connection (`adb forward tcp:9334 localabstract:chrome_devtools_remote`),
  call `Emulation.setGeolocationOverride` with the first walk's points, then each ride's
  `calls` coordinates every few seconds.
- Expected:
  - the dot moves, and the card advances with the right live line at each phase;
  - `navigator.vibrate` is called at approaching and alighting (wrap it to log);
  - after `Emulation.clearGeolocationOverride` for more than 60 s mid-ride, the count goes on
    by time;
  - stopping fixes right at a departure shows "Did you make the train?", and **Yes**
    carries on.
- Also start trip mode in the Android app against production after deploy, to confirm the dot
  appears there (Review Focus 1).

- [ ] **Step 6: Commit**

`git commit -m "Live trip mode: follows the rider, says the next move, buzzes, asks if unsure"`
