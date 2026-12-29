// "Try a new route": the visitor places stops on the map and the demand model estimates
// weekday riders, trips new to transit, and what existing agencies gain or lose.
//
// The model (model.js + engine.js, run by worker.js in web workers) is an origin-destination
// table of the region's transit trips fitted to August 2025 ridership. Its data is in
// data/model/. Nothing here calls the server beyond downloading these files.
/* global unpack */   // from model.js, a classic script in index.html (the worker shares it)
const $ = (id) => document.getElementById(id);
const COMPARE = 1.5;        // typical miss, as a factor, on routes hidden from the model
const SPEED = { local: 19, limited: 24, brt: 30, express: 45, rail: 50 };   // km/h, as in model.js
const CIRC = 1.25;          // streets are longer than straight lines
const KX = Math.cos(38.95 * Math.PI / 180);
const NEW = "#B8106B", UP = "#1F5FBF";
const NOTES = {
  riders: "Where this route's weekday riders start and end their trips",
  tr: "Weekday transit trips to and from each census tract, from the model",
  gap: "Trips a direct, frequent service would win from other modes",
  car: "Weekday trips by car today, drivers and passengers, from the model and the regional travel survey",
  all: "Weekday trips by every mode, mostly by car",
  "": "",
};
const FLOWS = [["Sudley and Manassas", 24454, 346], ["Sterling and Ashburn", 21332, 65], ["South Riding and Stone Ridge", 18527, 152],
  ["Burke and Fairfax City", 18064, 381], ["Kentlands and Germantown", 17273, 247], ["Bailey's Crossroads and Edsall Road", 16449, 353],
  ["Leesburg and Ashburn", 13008, 51], ["Fair Lakes and Fairfax City", 12859, 160], ["Chantilly and Fairfax County Parkway", 11717, 85],
  ["Severn and Glen Burnie", 7830, 31]];

const get = async (file) => {
  const r = await fetch(`data/model/${file}.json`);
  if (!r.ok) throw new Error(`${file}: ${r.status}`);
  return r.json();
};
const signed = (v, num) => `${Math.round(v) > 0 ? "+" : Math.round(v) < 0 ? "−" : ""}${num(Math.abs(v))}`;

export async function start({ map, maplibregl, el, num, line, padding, phone, reduceMotion, ZOOMS, track }) {
  const [counts, zones, summary, corridors, routes] = await Promise.all(["counts", "zones", "summary", "corridors", "routes"].map(get));
  let net = null, demand = null;              // the model's own data, larger, loaded in the background
  let route = { name: "", kind: "limited", hp: 12, ho: 20, stops: [] };     // stops: [node, lng, lat, name]
  let result = null, visible = false, layer = "riders", allOpps = false;
  let workers = [], warm = [], need = [], job = 0, run = null, failure = "";

  // -------------------------------------------------------------- map layers
  const firstLabel = map.getStyle().layers.find((l) => l.type === "symbol")?.id;
  const empty = { type: "FeatureCollection", features: [] };
  const point = (at, properties) => ({ type: "Feature", geometry: { type: "Point", coordinates: at }, properties });
  const grow = (prop) => ["interpolate", ["linear"], ["zoom"], ...ZOOMS.flatMap(([z, k]) => [z, ["*", k, ["get", prop]]])];
  const round = { "line-cap": "round", "line-join": "round" };
  const unpackPath = (p) => p.split(" ").map((t) => { const [a, b] = t.split(","); return [a / 1e4 - 79, b / 1e4 + 37]; });
  map.addSource("np-network", { type: "geojson", data: { type: "FeatureCollection", features: routes.flatMap((r, id) =>
    ["Metrorail", "VRE"].includes(r.a) ? [] : r.p.map((p) => ({ type: "Feature", properties: { id }, geometry: { type: "LineString", coordinates: unpackPath(p) } }))) } });
  for (const id of ["np-zones", "np-line", "np-stops", "np-hover"]) map.addSource(id, { type: "geojson", data: empty });
  map.addLayer({ id: "np-network", type: "line", source: "np-network", layout: round,
    paint: { "line-color": "#4A5651", "line-opacity": 0.32, "line-width": ["interpolate", ["linear"], ["zoom"], 8, 0.5, 11, 1, 15, 2.5] } }, firstLabel);
  map.addLayer({ id: "np-zones", type: "circle", source: "np-zones",
    paint: { "circle-color": ["get", "color"], "circle-opacity": 0.38, "circle-radius": grow("size") } }, firstLabel);
  map.addLayer({ id: "np-case", type: "line", source: "np-line", layout: round, paint: { "line-color": "#fff", "line-width": 9 } });
  map.addLayer({ id: "np-line", type: "line", source: "np-line", layout: round, paint: { "line-color": NEW, "line-width": 5 } });
  map.addLayer({ id: "np-stops", type: "circle", source: "np-stops",
    paint: { "circle-color": "#fff", "circle-radius": ["case", ["get", "end"], 7, 5], "circle-stroke-color": NEW, "circle-stroke-width": 3 } });
  map.addLayer({ id: "np-hover", type: "circle", source: "np-hover",
    paint: { "circle-color": NEW, "circle-opacity": 0.25, "circle-radius": 9, "circle-stroke-color": NEW, "circle-stroke-width": 1.5 } });
  const LAYERS = ["np-network", "np-zones", "np-case", "np-line", "np-stops", "np-hover"];

  function drawRoute() {
    const at = route.stops.map((s) => [s[1], s[2]]);
    map.getSource("np-line").setData(at.length > 1 ? { type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: at } } : empty);
    map.getSource("np-stops").setData({ type: "FeatureCollection", features: at.map((a, i) => point(a, { end: i === 0 || i === at.length - 1 })) });
  }
  // Circles are scaled to the 13th-largest tract, so one airport or mall doesn't shrink the rest.
  const top = Object.fromEntries(["all", "car", "tr", "gap"].map((k) => [k, [...zones[k]].sort((a, b) => b - a)[12]]));
  function drawZones() {
    const values = layer === "riders" ? result?.n : zones[layer];
    const most = layer === "riders" ? Math.max(1, ...(values || [])) : top[layer];
    const color = layer === "riders" || layer === "gap" ? NEW : UP;
    map.getSource("np-zones").setData(!values ? empty : { type: "FeatureCollection", features: corridors.at.flatMap((at, i) =>
      values[i] > most * 0.0005 ? [point(at, { color, size: Math.max(1, 14 * Math.sqrt(Math.min(values[i] / most, 2.2))) })] : []) });
    $("zones").value = layer;
    $("zoneNote").textContent = layer === "riders" && !result ? "Estimate a route to see where its riders come from" : NOTES[layer];
  }
  function fit() {
    if (route.stops.length < 2) return;
    const b = new maplibregl.LngLatBounds();
    route.stops.forEach((s) => b.extend([s[1], s[2]]));
    map.fitBounds(b, { padding: padding(), maxZoom: 14, duration: reduceMotion ? 0 : 900 });
  }

  // -------------------------------------------------------------- the route
  function minutes() {
    const t = [0];
    for (let i = 1; i < route.stops.length; i++) {
      const [, x0, y0] = route.stops[i - 1], [, x1, y1] = route.stops[i];
      t.push(t[i - 1] + Math.hypot((x0 - x1) * KX * 111.32, (y0 - y1) * 110.574) * CIRC / SPEED[route.kind] * 60);
    }
    return t;
  }
  // Weekday bus or train hours: 7 h of peak service, 11 h of off-peak, 10 % layover.
  function serviceHours() {
    const cycle = 2 * minutes().at(-1) * 1.1 / 60, at = (h) => (h ? cycle * 60 / h : 0);
    return at(route.hp) * 7 + at(route.ho) * 11;
  }
  function drawForm() {
    $("rname").value = route.name; $("kind").value = route.kind; $("hp").value = route.hp; $("ho").value = route.ho;
    const n = route.stops.length;
    $("stopCount").textContent = n === 0 ? "No stops yet" : n === 1 ? "1 stop. Add at least one more." : `${n} stops, ${Math.round(minutes().at(-1))} minutes end to end`;
    $("stops").replaceChildren(...route.stops.map((s, i) => {
      const b = el("button", { type: "button", textContent: "×", title: "Remove this stop" });
      b.setAttribute("aria-label", `Remove ${s[3]}`);
      b.addEventListener("click", () => { route.stops.splice(i, 1); edited(); });
      return el("li", {}, el("span", { textContent: s[3] }), b);
    }));
    $("undo").disabled = !n; $("run").disabled = n < 2; $("share").hidden = n < 2;
  }
  function cancel() { job++; run = null; workers.forEach((w) => w.postMessage({ stop: job })); }
  function edited() {         // any change makes the last estimate out of date
    cancel(); result = null;
    drawForm(); drawRoute(); drawZones(); drawResult(); drawStatus();
  }

  // -------------------------------------------------------------- the model
  const sum = (a) => a.reduce((x, y) => x + y, 0);
  function drawStatus() {
    const done = sum(warm), total = sum(need), preparing = !demand || done < total;
    let text = "", share = 0;
    if (failure) text = `The model couldn't run in this browser (${failure}). The corridors below still work.`;
    else if (run) {
      share = preparing ? (total ? done / total : 0) : sum(run.done) / total;
      text = preparing ? "Getting the model ready, then estimating…" : "Estimating. The numbers firm up as it goes…";
    } else if (preparing && route.stops.length && !result) {
      share = total ? done / total : 0;
      text = "Getting the model ready. You can keep placing stops.";
    }
    $("status").hidden = !text; $("statusText").textContent = text; $("statusBar").style.width = `${100 * share}%`;
  }
  function startWorkers() {
    const cores = navigator.hardwareConcurrency || 4, small = (navigator.deviceMemory || 8) < 8 || phone.matches || matchMedia("(pointer: coarse)").matches;
    const n = Math.max(1, Math.min(small ? 3 : 7, cores - 1));
    const order = [...demand.dests.keys()].sort((a, b) => zones.tr[demand.dests[b]] - zones.tr[demand.dests[a]]);   // busiest places first
    const fail = (why) => { failure = why || "it stopped"; run = null; drawStatus(); };
    for (let i = 0; i < n; i++) {
      const mine = order.filter((_, k) => k % n === i), w = new Worker("worker.js");
      need[i] = mine.length; warm[i] = 0;
      w.onerror = (e) => fail(e.message);
      w.onmessage = ({ data: m }) => {
        if (m.err) return fail(m.err);
        if (m.warm !== undefined) { warm[i] = m.warm; return drawStatus(); }
        if (!run || m.job !== job) return;
        run.done[i] = m.n;
        if (m.A) { for (const k of ["raw", "o", "n"]) m.A[k].forEach((v, j) => { run[k][j] += v; }); run.min += m.A.min; m.A.from.forEach((v, j) => { run.from[j] += v; }); }
        if (m.done) run.finished++;
        const partial = run.finished < workers.length;
        result = { raw: run.raw, n: run.n, gain: sum(run.o), min: run.min, from: run.from, partial };
        if (!partial) { run = null; layer = "riders"; track("analyzer_estimate_done", { route_type: route.kind }); }
        drawResult(); drawZones(); drawStatus();
      };
      w.postMessage({ init: 1, N: net, D: demand, mine });
      workers.push(w);
    }
  }
  const loading = Promise.all([get("network"), get("demand")]).then(async ([a, b]) => {
    net = await unpack(a); demand = await unpack(b);
    startWorkers();
    drawStatus();
  }).catch((e) => { failure = e.message || String(e); run = null; drawStatus(); });

  function begin() { track("analyzer_estimate_start", { route_type: route.kind }); estimate(); }
  function estimate() {
    if (route.stops.length < 2 || failure) return drawStatus();
    cancel(); result = null; drawResult();
    if (!demand) { run = { done: [0], waiting: true }; loading.then(() => { if (run?.waiting) { run = null; estimate(); } }); return drawStatus(); }
    const Z = demand.lat.length, C = counts.length;
    run = { raw: new Float64Array(C + 1), o: new Float64Array(Z), n: new Float64Array(Z), min: 0, from: [0, 0, 0, 0], done: workers.map(() => 0), finished: 0 };
    workers.forEach((w) => w.postMessage({ job, route: { nodes: route.stops.map((s) => s[0]), t: minutes(), h: [route.hp, route.ho], kind: route.kind } }));
    drawStatus();
  }

  // -------------------------------------------------------------- the answer
  function changes(title, note, rows, show = (v) => signed(v, num)) {
    if (!rows.length) return [];
    const most = Math.max(...rows.map((r) => Math.abs(r[1])));
    return [el("h3", { textContent: title }), el("p", { className: "note", textContent: note }), el("ul", { className: "change" }, ...rows.map(([name, v]) => {
      const bar = el("i", { className: v < 0 ? "down" : "" }), w = 50 * Math.abs(v) / most;
      bar.style.left = `${v < 0 ? 50 - w : 50}%`; bar.style.width = `${w}%`;
      return el("li", {}, el("span", { textContent: name }), el("span", { className: "track" }, bar), el("b", { textContent: show(v) }));
    }))];
  }
  function drawResult() {
    const box = $("result");
    box.hidden = !result;
    if (!result) return box.replaceChildren();
    const riders = result.raw[counts.length], hours = serviceHours(), agencies = {}, lines = [];
    counts.forEach(([kind, agency, name], i) => {
      const v = result.raw[i];
      if (kind === "r") lines.push([`${agency} ${name}`, v]);
      if (kind === "r" && ["Metrorail", "VRE"].includes(agency)) return;      // these count station entries, not lines
      agencies[agency] = (agencies[agency] || 0) + (kind === "r" ? v : v / 2);
    });
    const largest = (rows, n) => rows.filter((r) => Math.abs(r[1]) >= 2).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])).slice(0, n);
    const fact = (value, what) => el("div", {}, el("dt", { textContent: what }), el("dd", { textContent: value }));
    box.replaceChildren(
      el("p", { className: "big", textContent: num(riders) }),
      el("p", { className: "note", textContent: result.partial ? "riders a weekday so far"
        : `riders a weekday. When existing routes were hidden and predicted, about half landed within a factor of ${COMPARE}. Here that means ${num(riders / COMPARE)} to ${num(riders * COMPARE)}, and it could fall outside.` }),
      el("dl", { className: "totals" },
        fact(num(result.gain), "trips new to transit"), fact((hours ? riders / hours : 0).toFixed(1), "riders per service hour"),
        fact(num(hours), "service hours a weekday"), fact(num(result.min / 60), "rider-hours saved a weekday")),
      ...changes("Where the new transit trips come from", "Weekday trips. The rest of the riders already use transit.",
        [["Car trips today", result.from[1]], ["Trips not made today", result.from[0]], ["Walking and cycling", result.from[2]], ["School bus, taxi and other", result.from[3]]].filter((r) => r[1] >= 0.5), num),
      ...changes("Change by agency", "Weekday boardings, without the new route", largest(Object.entries(agencies), 7)),
      ...changes("Routes most affected", "Riders gained by feeding the route, or lost to it", largest(lines, 8)));
  }

  // -------------------------------------------------------------- suggested corridors
  const list = corridors.corridors, score = { gph: (o) => o.gain / o.hours, rph: (o) => o.riders / o.hours, riders: (o) => o.riders };
  const sparse = (pairs, n) => { const a = new Float64Array(n); for (let i = 0; i < pairs.length; i += 2) a[pairs[i]] = pairs[i + 1]; return a; };
  function load(o) {
    cancel();
    route = { name: o.name, kind: o.kind, hp: o.h[0], ho: o.h[1], stops: o.stops.map((s) => [...s]) };
    result = { raw: sparse(o.raw, counts.length + 1), n: sparse(o.n, corridors.at.length), gain: o.gain, min: o.min, from: o.from, partial: false };
    layer = "riders";
    drawForm(); drawRoute(); drawZones(); drawResult(); drawStatus(); fit();
  }
  function drawOpps() {
    const by = $("rank").value, f = score[by];
    $("oppUnit").textContent = { gph: "Picked from 450 corridors tested. Trips new to transit for each hour of service.", rph: "Picked from 450 corridors tested. Riders for each hour of service.", riders: "Picked from 450 corridors tested. Riders a weekday." }[by];
    $("opps").replaceChildren(...[...list].sort((a, b) => f(b) - f(a)).slice(0, allOpps ? undefined : 6).map((o, i) => {
      const b = el("button", { type: "button" }, el("span", { className: "n", textContent: i + 1 }),
        el("span", {}, o.name, el("small", { textContent: `${num(o.riders)} riders, ${num(o.gain)} new to transit` })),
        el("b", { textContent: by === "riders" ? num(o.riders) : f(o).toFixed(1) }));
      b.addEventListener("click", () => { track("analyzer_corridor_open", { corridor: o.name }); load(o); $("content").scrollTop = 0; });
      return el("li", {}, b);
    }));
    $("moreOpps").textContent = allOpps ? "Show the top 6" : `Show all ${list.length}`;
  }

  // -------------------------------------------------------------- a link that rebuilds the route
  const toHash = () => `#r=${[route.kind, route.hp, route.ho, ...route.stops.map((s) => `${s[1].toFixed(4)},${s[2].toFixed(4)}`)].join("~")}~${encodeURIComponent(route.name)}`;
  function fromHash(hash) {
    const part = hash.slice(3).split("~");
    if (part.length < 6 || !(part[0] in SPEED)) return null;
    const at = part.slice(3, -1).map((p) => p.split(",").map(Number));
    if (at.length > 40 || at.some((p) => p.length !== 2 || !p.every(Number.isFinite))) return null;
    let name = "Shared route";
    try { name = decodeURIComponent(part.at(-1)).slice(0, 80) || name; } catch { /* a cut-off link */ }
    const every = (v, low) => Math.max(low, Math.min(120, Math.round(+v) || 0));
    return { name, kind: part[0], hp: every(part[1], 2), ho: +part[2] ? every(part[2], 2) : 0, at };
  }
  // Nearest stop to a place. Rail stations have street stops beside them, which routes use.
  function nearest([x, y]) {
    let best = Infinity, node = -1;
    for (let i = 0; i < net.nst; i++) {
      if (net.nrail[i]) continue;
      const d = ((net.nlon[i] - x) * KX) ** 2 + (net.nlat[i] - y) ** 2;
      if (d < best) { best = d; node = i; }
    }
    return { stop: [node, net.nlon[node], net.nlat[node], net.nname[node]], km: Math.sqrt(best) * 111 };
  }

  // -------------------------------------------------------------- controls
  const popup = new maplibregl.Popup({ closeButton: false, closeOnClick: false, maxWidth: "280px", offset: 12 });
  map.on("click", (e) => {
    if (!visible) return;
    if (!net) { $("hint").textContent = "Loading the region's stops. Try again in a moment."; return; }
    const { stop, km } = nearest([e.lngLat.lng, e.lngLat.lat]);
    if (km > 3) { $("hint").textContent = "No existing stop near there. Place stops closer to current service."; return; }
    if (route.stops.at(-1)?.[0] === stop[0]) return;
    if (route.stops.length >= 40) { $("hint").textContent = "A route can have up to 40 stops."; return; }
    $("hint").textContent = "Tap or click the map to place stops. Each one snaps to the nearest existing stop.";
    route.stops.push(stop);
    popup.remove();
    edited();
  });
  map.on("mousemove", (e) => {
    if (!visible || !net) return;
    const { stop, km } = nearest([e.lngLat.lng, e.lngLat.lat]), close = km < 3;
    map.getSource("np-hover").setData(close ? point([stop[1], stop[2]], {}) : empty);
    const ids = [...new Set(map.queryRenderedFeatures([[e.point.x - 3, e.point.y - 3], [e.point.x + 3, e.point.y + 3]], { layers: ["np-network"] }).map((f) => f.properties.id))];
    if (!ids.length) return void popup.remove();
    const every = (h) => (h ? `every ${h} min` : "none");
    popup.setLngLat(e.lngLat).setDOMContent(el("div", { className: "pop" }, ...ids.slice(0, 5).map((i) => routes[i]).map((r) =>
      el("p", {}, el("b", { textContent: `${r.a} ${r.r}` }), ` ${num(r.y)} riders a weekday (model). Peak ${every(r.h[0])}, midday ${every(r.h[1])}.`)),
      ids.length > 5 ? el("p", { textContent: `and ${ids.length - 5} more routes` }) : null)).addTo(map);
  });
  map.getCanvas().addEventListener("mouseleave", () => { popup.remove(); map.getSource("np-hover").setData(empty); });

  $("undo").addEventListener("click", () => { route.stops.pop(); edited(); });
  $("clear").addEventListener("click", () => { route = { ...route, name: "New route", stops: [] }; edited(); });
  $("run").addEventListener("click", () => { begin(); $("content").scrollTop = 0; });
  $("rname").addEventListener("input", (e) => { route.name = e.target.value; });
  $("kind").addEventListener("change", (e) => { route.kind = e.target.value; edited(); });
  $("hp").addEventListener("change", (e) => { route.hp = Math.max(2, Math.min(120, Math.round(+e.target.value) || 12)); edited(); });
  $("ho").addEventListener("change", (e) => { const v = Math.round(+e.target.value) || 0; route.ho = v ? Math.max(2, Math.min(120, v)) : 0; edited(); });
  $("zones").addEventListener("change", (e) => { layer = e.target.value; drawZones(); });
  $("rank").addEventListener("change", drawOpps);
  $("moreOpps").addEventListener("click", () => { allOpps = !allOpps; drawOpps(); });
  $("share").addEventListener("click", async () => {
    track("analyzer_route_share", { route_type: route.kind });
    const url = `${location.origin}${location.pathname}${toHash()}`;
    history.replaceState(null, "", toHash());
    let said = "Link copied";
    try { await navigator.clipboard.writeText(url); } catch { said = "The link is in the address bar"; }
    $("share").textContent = said;
    setTimeout(() => { $("share").textContent = "Copy a link to this route"; }, 2500);
  });

  $("flows").append(...FLOWS.map(([name, all, transit]) => el("tr", {}, el("td", { textContent: name }), el("td", { textContent: num(all) }), el("td", { textContent: `${(100 * transit / all).toFixed(1)}%` }))));
  const close = summary.agencies.filter((a) => Math.abs(a.after / a.actual - 1) <= 0.035).length, before = summary.hist[0], after = summary.hist.at(-1);
  $("trust").append(...[
    "This is an estimate for comparing ideas, not a forecast to plan service on.",
    `The model works out where people travel from the ridership on this map, the region's timetables, and trips by every mode. It matches ${close} of ${summary.agencies.length} agencies within about 3%. Its typical miss on a single route or station is ${after[1]}%, down from ${before[1]}% before fitting. A few places miss by more, because the phone data shows too few trips there: Metro Center comes out about a third low.`,
    "The harder test: 322 bus routes were hidden from the model and predicted. 70% came out within a factor of two, and the typical miss was a factor of 1.6. MTA routes around Baltimore were harder (66%, 1.7) than the other 258 (71%, 1.5). Routes with under 500 riders a day tended to come out too high, typically 1.8 times the real count, and routes over 2,000 about 18% low. Hidden rail stations were harder still, with 59% within a factor of two.",
    "Ridership is from August 2025 and timetables are from fall 2026. Trip patterns by every mode come from two weeks of October 2019 phone data, before remote work spread.",
    "Some trips only happen because transit makes them possible. In federal surveys at 19 U.S. transit agencies, 21% of transit trips would not have been made without it. The model lets trips between two places grow as travel between them gets easier, at the rate that matches that answer. Those surveys are from 1996–98 and were not designed to represent the whole country, so this is the least certain part of the estimate.",
    "Car trips are trips by every mode, less transit, less the share each county's residents walk, cycle or make another way in the regional travel survey of 2017–18. Longer trips are less likely to be on foot. The Baltimore area isn't in that survey, so it uses the regional shares.",
    "Fairfax Connector, OmniRide, GoPGC, CUE, MTA commuter buses and Baltimore's Circulator publish only totals, so their single routes are the model's guess. MTA local bus routes are matched to estimates for August 2025, made from June 2025 ridership.",
    "Routes run straight between stops at an average speed. Car times come from distance and density, not live traffic, and fares are a rough allowance.",
    "Southern Av, Naylor Rd, Suitland and Branch Av had no usable counts that month. New routes can't carry riders to Baltimore, though today's trips there are counted.",
    "Trip patterns: Kang and others, Multiscale dynamic human mobility flow dataset, Scientific Data 7:390 (2020). Population: 2020 Census. Trip totals and how people travel: Transportation Planning Board Regional Travel Survey, 2017–18. Trips not made without transit: U.S. DOT, 2002 Conditions and Performance report, chapter 14.",
    "The model runs in your browser, not on our server.",
  ].map((t) => el("li", { textContent: t })));

  // -------------------------------------------------------------- open on a shared route, or an example
  drawOpps();
  const shared = location.hash.startsWith("#r=") ? fromHash(location.hash) : null;
  if (shared) {
    route = { name: shared.name, kind: shared.kind, hp: shared.hp, ho: shared.ho, stops: [] };
    drawForm(); drawZones(); drawStatus();
    loading.then(() => {
      if (!net || route.stops.length) return;
      for (const at of shared.at) { const { stop } = nearest(at); if (route.stops.at(-1)?.[0] !== stop[0]) route.stops.push(stop); }
      edited(); fit(); begin();
    });
  } else load(list.find((o) => o.name.startsWith("Crystal City, Courthouse")) || list[0]);

  return {
    show(on) {
      visible = on;
      LAYERS.forEach((id) => map.setLayoutProperty(id, "visibility", on ? "visible" : "none"));
      if (!on) popup.remove(); else if (route.stops.length) fit();
    },
  };
}
