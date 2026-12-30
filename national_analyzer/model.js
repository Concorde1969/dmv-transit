// Riders on a long-distance bus route that does not run today. The same arithmetic as
// ridership_analysis/national/natdemand/newroute.py, on the fitted trips between 1,218 places.
const RAD = Math.PI / 180, NO = 1e9;

export function unpack(meta, pairs, reach, ratio) {          // three ArrayBuffers, unzipped
  const n = meta.n, m = n * (n - 1) / 2, at = (k) => new Uint16Array(pairs, k * m * 2, m);
  const [car, air, rail, bus, c0, tcar, mainRail, mainBus, airfare, railtime] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map(at);
  const exp = new Float64Array(65536); for (let i = 0; i < 65536; i++) exp[i] = Math.expm1(i / 3000);
  return { ...meta, m, car, air, rail, bus, c0, tcar, mainRail, mainBus, airfare, railtime, exp, reachMin: new Uint16Array(reach), ratioTab: new Uint16Array(ratio), nn: meta.nodes.length };
}
const access = (D, d, spread) => { const s = Math.min(spread, 25), t = Math.sqrt(d * d + 0.3 * s * s) * 1.25 / 35 * 60; return 8 + t + t * t / D.AK; };
export function roadMiles(D, a, b) {                          // stops: [node, lon, lat, place, name]
  return 69.05 * Math.hypot(b[2] - a[2], (b[1] - a[1]) * Math.cos(a[2] * RAD)) * D.ratioTab[a[3] * D.n + b[3]] / 1e4;
}
export function timing(D, stops, kind) {
  const mi = [], min = [0], f = kind === "express" ? D.ride.fast : 1;
  for (let i = 1; i < stops.length; i++) { const x = roadMiles(D, stops[i - 1], stops[i]); mi.push(x); min.push(min[i - 1] + f * (D.ride.a + D.ride.b * x + D.ride.c * Math.sqrt(x))); }
  return { mi, min };
}

// Fares today, by road miles. Trains on the Northeast Corridor cost more.
export const busFare = (D, mi) => D.fares.bus[0] * Math.max(mi, 20) ** D.fares.bus[1];
const corridor = (p) => p[2] > 38.7 && p[2] < 42.6 && p[1] > -77.3 && p[1] < -70.9;
const straight = (A, B) => { const h = Math.sin((B[2] - A[2]) * RAD / 2) ** 2 + Math.cos(A[2] * RAD) * Math.cos(B[2] * RAD) * Math.sin((B[1] - A[1]) * RAD / 2) ** 2; return 2 * 3958.8 * Math.asin(Math.sqrt(h)); };
// Share of people on a dearer, faster mode for whom the money saved is worth the extra hours.
const moves = (D, fare, bus, cb, cm, v) => { const s = fare - bus, h = Math.max(cb - cm, 15) / 60; return s <= 0 ? 0 : 1 / (1 + (v * h / s) ** D.fares.SP); };
function other(D, i, j, q, d) {               // flying and the train between two places: fare and door-to-door minutes
  const A = D.places[i], B = D.places[j], road = d * D.ratioTab[i * D.n + j] / 1e4, [a, b, c] = D.fares.rail;
  return { road, bus: busFare(D, road), airfare: (D.airfare[q] >> 1) / 10, listed: D.airfare[q] & 1, airtime: A[5] + B[5] + 180 + 0.11 * d, railfare: a * road ** b * (corridor(A) && corridor(B) ? c : 1), railtime: D.railtime[q] === 65535 ? 1e6 : D.railtime[q] / 10 };
}
export function compare(D, stops) {           // the two ends of a route
  const x = stops[0][3], y = stops.at(-1)[3]; if (x === y) return null;
  const i = Math.min(x, y), j = Math.max(x, y), q = i * (2 * D.n - i - 1) / 2 + (j - i - 1);
  return { a: D.places[x][0], b: D.places[y][0], trips: D.exp[D.air[q]], ...other(D, i, j, q, straight(D.places[i], D.places[j])) };
}

export function estimate(D, stops, weekly, kind, r = 1) {      // r: this route's fare against today's typical fare
  const K = stops.length, n = D.n, { mi, min } = timing(D, stops, kind), wait = D.KW * Math.sqrt(10080 / Math.max(weekly, 0.25)), [p0, p1, p2, p3, lka, lkr] = D.par, ka = Math.exp(lka), kr = Math.exp(lkr), ed = D.fares.ed, VA = D.fares.VA, VR = D.fares.VR, lean = r < 1 ? ed * (r - 1) / -p1 : 0, MU = D.MU, g = D.gamma;
  const acc = new Float64Array(n * K).fill(NO), con = new Float64Array(n * K).fill(NO), near = new Float64Array(n).fill(NO);
  for (let i = 0; i < n; i++) {
    const [, lo, la, spread] = D.places[i], lim = Math.max(D.reach, 1.5 * spread), cos = Math.cos(la * RAD);
    for (let k = 0; k < K; k++) {
      const d = 69.05 * Math.hypot(la - stops[k][2], (lo - stops[k][1]) * cos);
      if (d <= lim) acc[i * K + k] = access(D, d, spread);
      if (stops[k][0] >= 0) { const r = D.reachMin[i * D.nn + stops[k][0]]; if (r < 65535) con[i * K + k] = r / 10; }
      near[i] = Math.min(near[i], acc[i * K + k], con[i * K + k]);
    }
  }
  const O = new Float64Array(K * K * 6), best = new Float64Array(K * K), riders = new Float64Array(n), lost = new Float64Array(D.routes.length);
  const u = (c, tc) => p0 + p1 * Math.log(c / tc) + p3 * Math.max(c - 480, 0) / 60;
  const direct = new Float64Array(n); for (let i = 0; i < n; i++) { let a = NO; for (let k = 0; k < K; k++) a = Math.min(a, acc[i * K + k]); direct[i] = a; }
  for (let i = 0, q = 0; i < n; i++) for (let j = i + 1; j < n; j++, q++) {
    if (!D.car[q] || (direct[i] === NO && direct[j] === NO)) continue;
    const c0 = D.c0[q] === 65535 ? 1e6 : D.c0[q] / 10, cut = Math.min(5000, (c0 + 90) / (1 - lean));
    if (near[i] + near[j] + wait > cut) continue;
    let m = NO;
    for (let k = 0; k < K; k++) for (let l = 0; l < K; l++) {
      const o = k * K + l;
      if (k === l) { best[o] = NO; continue; }
      const ai = acc[i * K + k], aj = acc[j * K + l], x = Math.min(ai + aj, con[i * K + k] + aj, ai + con[j * K + l]) + Math.abs(min[k] - min[l]) + wait;
      best[o] = x; if (x < m) m = x;
    }
    if (m > cut) continue;
    let s = 0;
    for (let o = 0; o < K * K; o++) { if (best[o] - m > 90) best[o] = -1; else s += best[o] = Math.exp(-MU * (best[o] - m)); }
    const cn = m - Math.log(s) / MU, tc = D.tcar[q] / 10, car = D.exp[D.car[q]], air = D.exp[D.air[q]], rail = D.exp[D.rail[q]], B0 = D.exp[D.bus[q]];
    const dist = straight(D.places[i], D.places[j]), o = other(D, i, j, q, dist), ld = p2 * Math.log(dist / 150), byRail = o.railtime < 1e5 ? moves(D, o.airfare, o.railfare, o.railtime, o.airtime, VA) : 0;
    const fly = (f, c) => Math.max(moves(D, o.airfare, f, c, o.airtime, VA) - byRail, 0), train = (f, c) => (o.railtime < 1e5 ? moves(D, o.railfare, f, c, o.railtime, VR) : 0);
    let share = 1, c1 = cn, E0 = 0, A0 = 0, R0 = 0, e0 = 1, k0 = 1;
    if (c0 < 1e5) {
      const dear = -ed * (r - 1) * cn / -p1, e = MU * (cn + dear - c0), z = e > -500 ? Math.exp(-e) : 1e200;
      share = z / (1 + z); c1 = Math.max(c0 - Math.log(1 + z) / MU - share * dear, 15);
      A0 = ka * fly(o.bus, c0); R0 = kr * train(o.bus, c0); e0 = Math.exp(Math.min(2.5, u(c0, tc) + ld)); k0 = B0 / Math.max(car * e0 + air * A0 + rail * R0, 1e-9);
      A0 = Math.min(k0 * A0, A0 / ka); R0 = Math.min(k0 * R0, R0 / kr); E0 = k0 * car * e0 > 0 ? Math.max(B0 - air * A0 - rail * R0, 0) : 0;
    }
    const paid = o.bus * (1 + (r - 1) * share), e1 = Math.exp(Math.min(2.5, u(c1, tc) + ld) + ed * (r - 1) * share), E1 = Math.max(c0 < 1e5 ? E0 * e1 / e0 : car * e1, E0);
    const A1 = Math.max(Math.min(k0 * ka, 1) * fly(paid, c1), A0), R1 = Math.max(Math.min(k0 * kr, 1) * train(paid, c1), R0);
    const S = car + E0, x = (E1 - E0) / S, f = (1 + x) ** (g - 1), B1 = E1 * f + air * A1 + rail * R1, N = B1 * share, taken = Math.max(B0 - B1 * (1 - share), 0), made = S * ((1 + x) ** g - 1);
    const fc = car * (1 - f), fa = air * (A1 - A0), ft = rail * (R1 - R0);
    riders[i] += N; riders[j] += N;
    if (D.mainBus[q] < 65535) lost[D.mainBus[q]] += taken;
    if (D.mainRail[q] < 65535) lost[D.mainRail[q]] += ft;
    for (let k = 0; k < K; k++) for (let l = 0; l < K; l++) {
      const p = best[k * K + l] / s; if (p <= 0) continue;
      const o = (Math.min(k, l) * K + Math.max(k, l)) * 6;
      O[o] += N * p; O[o + 1] += fc * p; O[o + 2] += fa * p; O[o + 3] += ft * p; O[o + 4] += taken * p; O[o + 5] += made * p;
    }
  }
  // A bus has 50 seats. Where a section would carry more, the riders on it are turned away.
  const trips = 2 * weekly * 365 / 7, th = new Float64Array(K - 1), F = new Float64Array(K * K).fill(1); let on = [];
  for (let it = 0; it < 400; it++) {
    on = Array.from({ length: K - 1 }, (_, k) => { let v = 0; for (let a = 0; a <= k; a++) for (let b = k + 1; b < K; b++) v += O[(a * K + b) * 6] * F[a * K + b]; return v / trips; });
    if (Math.max(...on) <= D.seats * 1.005 && on.every((v, k) => th[k] >= -0.01 || v >= D.seats * 0.98)) break;
    for (let k = 0; k < K - 1; k++) th[k] = Math.min(0, th[k] + 0.4 * Math.log(D.seats / Math.max(on[k], 1e-9)));
    for (let a = 0; a < K; a++) for (let b = a + 1; b < K; b++) { let v = 0; for (let k = a; k < b; k++) v += th[k]; F[a * K + b] = Math.exp(v); }
  }
  const src = new Float64Array(6), atStop = new Float64Array(K); let raw = 0, revenue = 0;
  for (let a = 0; a < K; a++) for (let b = a + 1; b < K; b++) { const o = a * K + b; raw += O[o * 6]; revenue += O[o * 6] * F[o] * r * busFare(D, roadMiles(D, stops[a], stops[b])); for (let k = 0; k < 6; k++) src[k] += O[o * 6 + k] * F[o]; atStop[a] += O[o * 6] * F[o]; atStop[b] += O[o * 6] * F[o]; }
  const keep = raw ? src[0] / raw : 1, miles = mi.reduce((a, b) => a + b, 0);
  for (let i = 0; i < n; i++) riders[i] *= keep;
  return { riders: src[0], revenue, fare: r * busFare(D, roadMiles(D, stops[0], stops[K - 1])), typical: busFare(D, roadMiles(D, stops[0], stops[K - 1])), r, src: Array.from(src), load: on.reduce((a, v, k) => a + v * mi[k], 0) / miles, on, minutes: min[K - 1], miles, trips, full: th.some((v) => v < -0.01), atStop: Array.from(atStop), n: Array.from(riders), lost: Array.from(lost, (v) => v * keep) };
}
