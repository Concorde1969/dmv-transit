// Made-up trips on a straight north-south line, so distances are exact: stops every 800 m.
export const M = 1 / 111320;                 // degrees of latitude per meter
export const LAT0 = 38.9, LON0 = -77.03, T0 = 1800000000;
export const at = (north_m, east_m = 0) => ({ lat: LAT0 + north_m * M, lon: LON0 + east_m * M / Math.cos(LAT0 * Math.PI / 180) });
export const fix = (p, t, accuracy = 10) => ({ ...p, accuracy, t });

// Walk 500 m north to stop 0, ride stops 0..4 (800 m and 120 s apart), walk 300 m east.
export function oneRide({ calls = true, spacing = 800, live = true, mode = "walk" } = {}) {
  const stops = [0, 1, 2, 3, 4].map((k) => ({ name: `Stop ${k}`, ...at(k * spacing), time: T0 + k * 120 }));
  const ride = { mode: "ride", route_type: "bus", route_short_name: "70", live, stops: 4,
    board: { ...stops[0], expected: stops[0].time }, alight: { ...stops[4], expected: stops[4].time } };
  if (calls) ride.calls = stops;
  const end = 4 * spacing;
  const legs = [
    { mode, duration_s: 400, to: { name: "Stop 0", ...at(0) } },
    ride,
    { mode: "walk", duration_s: 240, from: { name: "Stop 4", ...at(end) } },
  ];
  return { legs, destination: at(end, 300), stops };
}

// Out on one street and back on a parallel one 150 m east: stops 0..3 north, 4..7 south.
export function loopRide() {
  const pts = [[0, 0], [300, 0], [600, 0], [900, 0], [900, 150], [600, 150], [300, 150], [0, 150]];
  const stops = pts.map(([n, e], k) => ({ name: `L${k}`, ...at(n, e), time: T0 + k * 120 }));
  const ride = { mode: "ride", route_type: "bus", route_short_name: "L1", live: true, stops: 7, calls: stops,
    board: { ...stops[0], expected: stops[0].time }, alight: { ...stops[7], expected: stops[7].time } };
  const legs = [
    { mode: "walk", duration_s: 100, to: { name: "L0", ...at(0) } },
    ride,
    { mode: "walk", duration_s: 60, from: { name: "L7", ...at(0, 150) } },
  ];
  return { legs, destination: at(0, 250), stops };
}

// Off the first ride and onto a second that boards 60 m away (across the street).
export function closeTransfer() {
  const a = [0, 1, 2].map((k) => ({ name: `A${k}`, ...at(k * 800), time: T0 + k * 120 }));
  const b = [0, 1, 2].map((k) => ({ name: `B${k}`, ...at(1600 + k * 800, 60), time: T0 + 600 + k * 120 }));
  const ride = (s, line) => ({ mode: "ride", route_type: "bus", route_short_name: line, live: true, stops: 2, calls: s,
    board: { ...s[0], expected: s[0].time }, alight: { ...s[2], expected: s[2].time } });
  const legs = [
    { mode: "walk", duration_s: 300, to: { name: "A0", ...at(0) } },
    ride(a, "70"),
    { mode: "walk", duration_s: 60, transfer: true, to: { name: "B0", ...at(1600, 60) } },
    ride(b, "79"),
    { mode: "walk", duration_s: 60, from: { name: "B2", ...at(3200, 60) } },
  ];
  return { legs, destination: at(3200, 160), a, b };
}

// Two rides with a transfer walk: stops A0..A2, then 300 m east to B0..B2.
export function transfer() {
  const a = [0, 1, 2].map((k) => ({ name: `A${k}`, ...at(k * 800), time: T0 + k * 120 }));
  const b = [0, 1, 2].map((k) => ({ name: `B${k}`, ...at(1600 + k * 800, 300), time: T0 + 600 + k * 120 }));
  const ride = (s, line) => ({ mode: "ride", route_type: "rail", route_short_name: line, live: true, stops: 2, calls: s,
    board: { ...s[0], expected: s[0].time }, alight: { ...s[2], expected: s[2].time } });
  const legs = [
    { mode: "walk", duration_s: 300, to: { name: "A0", ...at(0) } },
    ride(a, "RD"),
    { mode: "walk", duration_s: 120, transfer: true, to: { name: "B0", ...at(1600, 300) } },
    ride(b, "OR"),
    { mode: "walk", duration_s: 60, from: { name: "B2", ...at(3200, 300) } },
  ];
  return { legs, destination: at(3200, 400), a, b };
}
