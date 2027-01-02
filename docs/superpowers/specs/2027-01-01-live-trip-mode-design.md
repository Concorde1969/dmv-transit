# Live trip mode: where you are and your next move

## Intent

Riding an unfamiliar system, the rider holds the phone, screen on, with the trip open. Today
trip mode is a card the rider steps through by hand (Back / Next): it doesn't know where they
are or what's next. It should follow them live. It shows where they are, moves to the
right step by itself, and always says the next move. The phone buzzes when it's time to get
off or to transfer.

## Goals

- A live "you" dot on the map through the whole trip, in the Android app and on the website.
- The step card advances on its own and says the next move in plain words:
  - Walking to a stop: how far, and how long until it leaves.
  - Waiting: when it comes.
  - On board: stops to go and the next stop's name.
  - One stop before getting off: "Get off at the next stop".
  - At a transfer: where to go and when the next ride leaves.
- A buzz at two moments on every ride: the stop before getting off, and arriving at the stop
  to get off (or to change).
- Keeps working underground, where GPS is lost, from the ride's live or scheduled times.
- Live times keep refreshing during the trip, so a late bus moves the countdown.
- The screen stays on while trip mode runs.

## Non-goals

- Alerts with the screen locked or the app in the background. That needs a native Android
  service (rejected below). The rider keeps the phone open.
- Push notifications, and reminders before the trip starts.
- Knowing which vehicle the rider is on from live vehicle positions.

## Anti-goals (a failure even if it "works")

- The rider's location leaves the phone. It is never sent to dmvtransit.com or anyone else.
- A wrong "Get off" buzz above ground from one bad GPS fix. Rough fixes are ignored, and
  progress never jumps backward.
- Buzzing at anything other than the two moments above and the "Did you make the train?"
  question.
- Planning a new trip because the app guessed wrong that a ride was missed. When it's unsure,
  it asks the rider first.
- Hedging: no "may be inaccurate" wording. The card states the next move, citing live or
  scheduled times as the app already does.

## Constraints

- Routes, stops and times come only from GTFS (via Transitland) and the agencies' live feeds,
  as today.
- It must work in the Android app (a Trusted Web Activity in Chrome) and in phone browsers.
  - Vibration uses `navigator.vibrate`. Chrome needs a tap first, and starting trip mode is
    that tap. iPhone Safari has no vibration; the card still changes.
  - The screen stays on with the Screen Wake Lock API, re-acquired when the page is shown
    again.
- In the Android app, `navigator.permissions.query` reports location as "prompt" even when
  it's allowed. So the permission check must never gate the watch. This is why the dot never
  appears in the app today (`watchMe` in app.js).
- Reduced motion is respected (no camera animation), as elsewhere in app.js.

## Approaches

1. **Chosen: the phone works it out.**
   - The planner includes every stop of each ride, with its time.
   - Trip mode combines GPS, the clock and those times to place the rider.
   - Private, and works with no signal underground.
   - Trade-off: underground it goes by time, so a train held in a tunnel can count a stop
     early until GPS returns. The rider will test this in personal use.
2. **The server follows the rider.**
   - The phone posts its location every few seconds, and the server can use WMATA's live
     train positions.
   - Rejected: location would leave the phone (a privacy policy change), it adds delay and
     server load, and it fails without signal, which is exactly where it would help.
3. **Native Android trip mode.**
   - Would work with the screen locked.
   - Rejected: not needed with the phone in hand, it would only work in the Android app, and
     Google Play reviews location tracking strictly.

The rider picked 1.

## Design

### 1. Stops along each ride (server)

- `_ride_leg` in `planning/live.py` already builds `calls`, the stops from boarding to
  getting off. Each ride leg gains `calls: [{name, lat, lon, time}]`, with the first entry
  the boarding stop and the last the alighting stop.
  - `time` is the scheduled epoch shifted by the ride's live delay. Without a delay, it's the
    scheduled time.
- This covers `/api/trip`, `/api/trip/chain` and the timed plans (`planning/timed.py`). They
  all build legs through `_ride_leg`.
- The MCP `plan_trip` tool drops `calls` from its output, so model responses stay the same
  size. *(Builder's call.)*

### 2. The tracker (new `static/tripfollow.js`, no page access)

- A pure module:
  - Input: the option's legs, the latest position fix (or none), and the time now.
  - Output: where the rider is, as `{leg, phase, stopIndex, stopsLeft, nextStop, metersLeft,
    secondsLeft, source: "gps" | "time"}`.
- It holds state between calls (the furthest point reached) so progress never goes backward.
  The exception is a deliberate Back in the card.
- Phases by leg:
  - **walk / bike / drive:** `walking` until within 40 m of the leg's end (or past it in the
    next leg's terms). Time to go is the next ride's departure minus now.
  - **ride, before boarding:** `waiting` while at the boarding stop and before the ride leaves.
  - **ride, on board:**
    - `riding`, with `stopIndex` the last stop passed.
    - `approaching` when the next stop is the alighting stop.
    - `alighting` once at the alighting stop.
- How a position is trusted:
  - A fix counts if its accuracy is 75 m or better and it's under 30 s old.
  - On a ride: it's snapped to the nearest stop along that ride (within 250 m), searching
    forward from the last one.
  - No trusted fix for 60 s (tunnels, underground stations): go by time against the calls'
    times. A stop counts as passed once its time has passed, and the source reads "time".
  - When trusted fixes return, GPS leads again. It never moves the rider backward.
- Thresholds are constants at the top of the module. *(Builder's call; tuned in testing.)*
- Tests run in Node (`node --test`) with made-up legs and fixes:
  - a Metro ride that loses GPS for three stops;
  - a bus ride with a rough fix;
  - a transfer;
  - a missed ride;
  - an unsure case (underground at departure) that asks, then goes on after Yes.

### 3. Trip mode (app.js)

- Start: the **Follow the trip** tap calls `watchPosition` straight away (no permission
  query). It asks on the website if needed; the app already has the permission.
- A `you-dot` marker, as today, which now actually appears.
- The camera follows the rider. It stops following when the rider pans, and a **Follow me**
  button brings it back. *(Builder's call.)*
- On each fix, and every 5 s by the clock, the tracker runs:
  - The step card moves to the tracker's step. A manual Back/Next holds that step until the
    tracker passes it.
  - Under the card's title, one live line:
    - walking: "4 min walk. The 70 leaves in 9 min."
    - waiting: "Arrives in 3 min."
    - riding: "3 stops to go. Next: Metro Center."
    - approaching: "Get off at the next stop: Gallery Place."
    - alighting: "Get off here." For a transfer: "Get off here. Then the Red Line toward
      Shady Grove at 9:14, from platform…" (the existing transfer text).
- Buzzes, once each per ride:
  - `approaching`: `vibrate([200, 100, 200])`.
  - `alighting`: `vibrate([400, 150, 400])`.
- Live refresh:
  - Every 30 s while trip mode is on and the page is visible, call `/api/trip/live` for the
    remaining rides.
  - Shift each ride's remaining call times by its delay.
  - A cancelled ride: the card says so, with a **Find a new trip** button that plans again
    from where they are (existing `replan`).
- Made it or missed it (added by the rider):
  - Once a ride's departure time has passed, the tracker reports one of three things:
    - `boarded`: trusted fixes are moving along the ride, past the boarding stop.
    - `missed`: a trusted fix under 30 s old is more than 400 m from the boarding stop and
      not along the ride's path, or the rider is still at the stop 3 minutes after the
      ride left with the next stop's time already passed.
    - `unsure`: anything else, such as no trusted fix (underground) or near the stop when it
      left.
  - `boarded`: the trip continues.
  - `missed`: the card says so, with **Find a new trip**.
  - `unsure`: the card asks "Did you make the train?" ("bus" for buses, "ferry" for ferries),
    with one buzz and two large buttons, **Yes** and **No**.
    - **Yes:** the ride counts as boarded and the trip carries on, by time until GPS agrees.
    - **No:** the card shows **Find a new trip**, the same as `missed`.
    - Until the rider answers, nothing is planned again, and the question stays on the card.
  - The app never plans a new trip on its own. It always waits for a **No** or a tap on
    **Find a new trip**.
- Screen wake lock while trip mode is on. Released when it ends.
- Leaving trip mode stops the watch, the timers and the wake lock.
- Multi-stop trips: trip mode follows the leg on screen, as it does today.

### 4. Testing

- Python tests cover `calls` on ride legs, and `plan_trip` output without them.
- Node tests cover the tracker.
- The full suite and `node --check` must pass.
- On the phone, over Chrome's debugging connection, `Emulation.setGeolocationOverride`
  replays a planned trip's coordinates to check the card, the buzz timing and underground
  fallback (no fix for 60 s). Then the rider tests real trips.

## Left to the builder

- Exact thresholds.
- The live line's wording for bike and drive legs.
- The **Follow me** button's look (it matches the map's existing buttons).
- Where the new module is loaded in `index.html`.
