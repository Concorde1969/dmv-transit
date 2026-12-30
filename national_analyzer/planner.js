// "Try a new route": the visitor places stops on the map and the model estimates riders a year,
// how full the buses would be, and how those people travel now. The model is model.js, run by
// worker.js in the browser. Nothing here calls the server beyond downloading its data.
import { timing, roadMiles, busFare } from "./model.js";
const $ = (id) => document.getElementById(id);
const NEW = "#B8106B", UP = "#1F5FBF";
const NOTES = {
  riders: "Where this route's riders start and end their trips",
  bus: "Intercity bus trips a year to and from each place, from the model",
  gap: "Bus trips a year that two direct buses a day to every other place would add",
  rail: "Train trips a year to and from each place, matched to Amtrak's station counts",
  air: "Air trips a year to and from each place, matched to the airfare report",
  car: "Car trips a year of 60 miles or more, from the federal travel survey and the model",
  "": "",
};
const signed = (v, num) => `${Math.round(v) > 0 ? "+" : Math.round(v) < 0 ? "−" : ""}${num(Math.abs(v))}`;
const about = (v) => (v >= 10000 ? Math.round(v / 1000) * 1000 : v >= 1000 ? Math.round(v / 100) * 100 : Math.round(v / 10) * 10);

export async function start({ map, maplibregl, el, num, padding, reduceMotion, ZOOMS, busItems, railItems, daily, track }) {
  const M = await fetch("data/model.json").then((r) => (r.ok ? r.json() : Promise.reject(new Error(`model.json: ${r.status}`))));
  const D = { ...M, ratioTab: null };
  let route = { name: "", kind: "coach", perday: 2, days: 7, fare: 1, stops: [] };     // fare: against today's typical bus fare. stops: [node, lng, lat, place, name]
  let result = null, prices = null, visible = false, layer = "riders", allOpps = false, ready = false, job = 0, waiting = false, failure = "", loaded = 0;
  const pc = (v) => `${Math.round(100 * v)}%`, T = M.test, places = M.places;

  // -------------------------------------------------------------- map layers
  const firstLabel = map.getStyle().layers.find((l) => l.type === "symbol")?.id;
  const empty = { type: "FeatureCollection", features: [] };
  const point = (at, properties) => ({ type: "Feature", geometry: { type: "Point", coordinates: at }, properties });
  const grow = (prop) => ["interpolate", ["linear"], ["zoom"], ...ZOOMS.flatMap(([z, k]) => [z, ["*", k, ["get", prop]]])];
  const round = { "line-cap": "round", "line-join": "round" };
  const network = [...busItems.map((b) => ({ ...b, rail: false })), ...railItems.map((r) => ({ ...r, rail: true }))];
  map.addSource("np-network", { type: "geojson", data: { type: "FeatureCollection", features: network.map((r, id) => ({ type: "Feature", properties: { id, rail: r.rail }, geometry: { type: "MultiLineString", coordinates: r.path } })) } });
  map.addSource("np-towns", { type: "geojson", data: { type: "FeatureCollection", features: M.nodes.map((s) => point([s[1], s[2]], {})) } });
  for (const id of ["np-zones", "np-line", "np-stops", "np-hover"]) map.addSource(id, { type: "geojson", data: empty });
  map.addLayer({ id: "np-network", type: "line", source: "np-network", layout: round,
    paint: { "line-color": ["case", ["get", "rail"], UP, "#4A5651"], "line-opacity": 0.35, "line-width": ["interpolate", ["linear"], ["zoom"], 3, 0.5, 8, 1.4, 12, 2.5] } }, firstLabel);
  map.addLayer({ id: "np-zones", type: "circle", source: "np-zones",
    paint: { "circle-color": ["get", "color"], "circle-opacity": 0.38, "circle-radius": grow("size") } }, firstLabel);
  map.addLayer({ id: "np-towns", type: "circle", source: "np-towns", minzoom: 5.5, paint: { "circle-color": "#fff", "circle-radius": 2.5, "circle-stroke-color": "#4A5651", "circle-stroke-width": 1 } }, firstLabel);
  map.addLayer({ id: "np-case", type: "line", source: "np-line", layout: round, paint: { "line-color": "#fff", "line-width": 8 } });
  map.addLayer({ id: "np-line", type: "line", source: "np-line", layout: round, paint: { "line-color": NEW, "line-width": 4.5 } });
  map.addLayer({ id: "np-stops", type: "circle", source: "np-stops",
    paint: { "circle-color": "#fff", "circle-radius": ["case", ["get", "end"], 7, 5], "circle-stroke-color": NEW, "circle-stroke-width": 3 } });
  map.addLayer({ id: "np-hover", type: "circle", source: "np-hover",
    paint: { "circle-color": NEW, "circle-opacity": 0.25, "circle-radius": 9, "circle-stroke-color": NEW, "circle-stroke-width": 1.5 } });
  const LAYERS = ["np-network", "np-zones", "np-towns", "np-case", "np-line", "np-stops", "np-hover"];

  function drawRoute() {
    const at = route.stops.map((s) => [s[1], s[2]]);
    map.getSource("np-line").setData(at.length > 1 ? { type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: at } } : empty);
    map.getSource("np-stops").setData({ type: "FeatureCollection", features: at.map((a, i) => point(a, { end: i === 0 || i === at.length - 1 })) });
  }
  // Circles are scaled to the 13th-largest place, so New York doesn't shrink the rest.
  const top = Object.fromEntries(["bus", "gap", "rail", "air", "car"].map((k) => [k, [...M.zones[k]].sort((a, b) => b - a)[12]]));
  function drawZones() {
    const values = layer === "riders" ? result?.n : M.zones[layer];
    const most = layer === "riders" ? Math.max(1, ...(values || [])) : top[layer];
    const color = layer === "riders" || layer === "gap" ? NEW : UP;
    map.getSource("np-zones").setData(!values ? empty : { type: "FeatureCollection", features: places.flatMap((p, i) =>
      values[i] > most * 0.001 ? [point([p[1], p[2]], { color, size: Math.max(1.5, 24 * Math.sqrt(Math.min(values[i] / most, 2.2))) })] : []) });
    $("zones").value = layer;
    $("zoneNote").textContent = layer === "riders" && !result ? "Estimate a route to see where its riders come from" : NOTES[layer];
  }
  function fit() {
    if (route.stops.length < 2) return;
    const b = new maplibregl.LngLatBounds();
    route.stops.forEach((s) => b.extend([s[1], s[2]]));
    map.fitBounds(b, { padding: padding(), maxZoom: 9, duration: reduceMotion ? 0 : 900 });
  }

  // -------------------------------------------------------------- the route
  const hours = (min) => { const m = Math.round(min / 5) * 5; return `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ""}`; };
  const cash = (v) => (v < 10 ? `$${v.toFixed(2)}` : `$${num(Math.round(v))}`);
  function drawFare() {
    $("fare").value = route.fare;
    let text = route.fare === 1 ? "typical today" : `${num(Math.round(100 * route.fare))}% of typical`;
    if (route.stops.length > 1 && D.ratioTab) { const mi = roadMiles(D, route.stops[0], route.stops.at(-1)), f = route.fare * busFare(D, mi); text = `${cash(f)}, ${text}`; }
    $("fareOut").textContent = text; $("fare").setAttribute("aria-valuetext", text);
  }
  function drawForm() {
    drawFare();
    $("rname").value = route.name; $("kind").value = route.kind; $("perday").value = route.perday; $("days").value = route.days;
    const n = route.stops.length;
    let text = n === 0 ? "No stops yet" : n === 1 ? "1 stop. Add at least one more." : `${n} stops`;
    if (n > 1 && D.ratioTab) { const { mi, min } = timing(D, route.stops, route.kind); text += `, ${num(mi.reduce((a, b) => a + b, 0))} miles by road, ${hours(min.at(-1))} end to end`; }
    $("stopCount").textContent = text;
    $("stops").replaceChildren(...route.stops.map((s, i) => {
      const b = el("button", { type: "button", textContent: "×", title: "Remove this stop" });
      b.setAttribute("aria-label", `Remove ${s[4]}`);
      b.addEventListener("click", () => { route.stops.splice(i, 1); edited(); });
      const town = places[s[3]][0], name = s[4] === town ? town : `${s[4]} · ${town}`;
      return el("li", {}, el("span", { textContent: result ? `${name}: ${num(about(result.atStop[i]))} on and off` : name }), b);
    }));
    $("undo").disabled = !n; $("run").disabled = n < 2; $("share").hidden = n < 2;
  }
  function edited() {         // any change makes the last estimate out of date
    job++; waiting = false; result = null; prices = null;
    drawForm(); drawRoute(); drawZones(); drawResult(); drawStatus();
  }

  // -------------------------------------------------------------- the model
  const worker = new Worker("worker.js", { type: "module" });
  function drawStatus() {
    let text = "";
    if (failure) text = `The model couldn't run in this browser (${failure}).`;
    else if (waiting) text = ready ? "Estimating…" : "Getting the model ready, then estimating…";
    $("status").hidden = !text; $("statusText").textContent = text; $("statusBar").style.width = `${ready ? 100 : 100 * loaded / 3}%`;
  }
  worker.onerror = (e) => { failure = e.message || "it stopped"; waiting = false; drawStatus(); };
  worker.onmessage = ({ data: m }) => {
    if (m.error) { failure = m.error; waiting = false; return drawStatus(); }
    if (m.loaded) { loaded++; return drawStatus(); }
    if (m.ready) { ready = true; D.ratioTab = new Uint16Array(m.ratio); drawForm(); if (waiting) send(); return drawStatus(); }
    if (m.job !== job) return;
    if (m.prices) { prices = m.prices; return drawResult(); }
    waiting = false; result = m.result; layer = "riders";
    track("analyzer_estimate_done", { route_type: route.kind });
    drawResult(); drawForm(); drawZones(); drawStatus();
  };
  worker.postMessage({ init: M });
  const send = () => worker.postMessage({ job, stops: route.stops, weekly: route.perday * route.days, kind: route.kind, fare: route.fare });
  function estimate() {
    if (route.stops.length < 2 || failure) return drawStatus();
    job++; waiting = true; result = null; prices = null; drawResult(); drawStatus();
    if (ready) send();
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
  function verdict(load) {
    if (load >= T.greyhound) return `Strong. With ${load.toFixed(0)} people on board on average, it would be at least as full as Greyhound's buses in 2004, the last year it reported.`;
    if (load >= T.greyhound / 2) return `Possible. ${load.toFixed(0)} people on board on average is well above the usual state-supported route, but below what Greyhound carried in 2004.`;
    if (load >= T.stateLoad) return `Would likely need public support. ${load.toFixed(0)} people on board on average is about what state-supported routes carry.`;
    return `Weak. ${load < 1 ? "Fewer than 1 person" : `${load.toFixed(1)} people`} on board on average is below the usual state-supported route.`;
  }
  // Riders and money at other fares. Tapping a row sets that fare.
  function priceTable(r) {
    const box = [el("h3", { textContent: "What people would pay" })];
    if (!prices) return [...box, el("p", { className: "note", textContent: "Trying other fares…" })];
    const best = prices.reduce((a, b) => (b.revenue > a.revenue ? b : a)), most = Math.max(...prices.map((p) => p.riders)), busMiles = r.trips * r.miles, near = prices.reduce((a, b) => (Math.abs(b.r - route.fare) < Math.abs(a.r - route.fare) ? b : a));
    const pays = prices.filter((p) => p.revenue / busMiles >= M.fares.cost), low = prices[0], typical = prices.find((p) => p.r === 1);
    const says = pays.length ? `Fares would cover the $${M.fares.cost.toFixed(2)} a mile that Greyhound and FlixBus spend at ${pays.length > 1 ? `${cash(pays[0].fare)} to ${cash(pays.at(-1).fare)}` : cash(pays[0].fare)}.` : `No fare here covers the $${M.fares.cost.toFixed(2)} a mile that Greyhound and FlixBus spend.`;
    return [...box, el("p", { className: "note", textContent: `${cash(best.fare)} end to end brings in the most money. ${says}` }),
      el("table", { className: "prices" }, el("thead", {}, el("tr", {}, ...["Fare", "Riders a year", "Would fly", "Fares per bus-mile"].map((t) => el("th", { scope: "col", textContent: t })))),
        el("tbody", {}, ...prices.map((p) => {
          const b = el("button", { type: "button", textContent: cash(p.fare), title: "Use this fare" }), bar = el("i"); bar.style.width = `${100 * p.riders / most}%`;
          b.setAttribute("aria-label", `Use a fare of ${cash(p.fare)}`);
          b.addEventListener("click", () => { route.fare = p.r; edited(); estimate(); $("content").scrollTop = 0; });
          return el("tr", { className: [p === best ? "best" : "", p === near && Math.abs(p.r - route.fare) < 0.01 ? "now" : ""].join(" ").trim() }, el("td", {}, b), el("td", {}, el("span", { textContent: num(about(p.riders)) }), bar), el("td", { textContent: num(about(p.air)) }), el("td", { textContent: `$${(p.revenue / busMiles).toFixed(2)}` }));
        }))),
      el("p", { className: "note", textContent: `Bold is the fare that brings in the most money. The shaded row is the fare set below.${low.load > 0.9 * M.seats && low.riders < 1.6 * typical.riders ? " At the lowest fares the buses are nearly full, so more buses would carry more people." : ""}` })];
  }
  function against(e, r) {
    if (!e || e.road < 60) return [];
    const row = (what, fare, min) => el("tr", {}, el("td", { textContent: what }), el("td", { textContent: cash(fare) }), el("td", { textContent: min ? hours(min) : "varies" }));
    return [el("h3", { textContent: `${e.a.split(",")[0]} to ${e.b.split(",")[0]}` }),
      el("table", {}, el("thead", {}, el("tr", {}, ...["", "One way", "Time"].map((t) => el("th", { scope: "col", textContent: t })))), el("tbody", {}, row("This bus", r.fare, r.minutes),
        ...(e.airtime < 1500 ? [row(e.listed ? "Air" : "Air (estimate)", e.airfare, e.airtime)] : []), ...(e.railtime < 1e5 && e.railtime < 3000 ? [row("Train (estimate)", e.railfare, 0)] : []))),
      el("p", { className: "note", textContent: "Bus time is on board only. Air counts getting to the airport, two hours there, and the flight." })];
  }
  function gauge(load) {
    const box = el("div", { className: "full" }), bar = el("i"), mark = (v, text) => { const s = el("span", {}, el("b", { textContent: text })); s.style.left = `${100 * v / M.seats}%`; return s; };
    bar.style.width = `${100 * Math.min(1, load / M.seats)}%`;
    box.append(bar, mark(T.stateLoad, "State routes"), mark(T.greyhound, "Greyhound 2004"));
    box.setAttribute("role", "img");
    box.setAttribute("aria-label", `${load.toFixed(1)} of ${M.seats} seats filled on average. State-supported routes: ${T.stateLoad.toFixed(1)}. Greyhound in 2004: ${T.greyhound.toFixed(1)}.`);
    return box;
  }
  function drawResult() {
    const box = $("result");
    box.hidden = !result;
    if (!result) return box.replaceChildren();
    const r = result, [, car, air, rail, bus, made] = r.src, lost = {};
    r.lost.forEach((v, i) => { if (v >= 1) { const [who, name] = M.routes[i], key = who === "Amtrak" ? `Amtrak ${name}` : `${who}: ${name}`; lost[key] = (lost[key] || 0) - v; } });
    const who = {}; r.lost.forEach((v, i) => { if (v >= 1) who[M.routes[i][0]] = (who[M.routes[i][0]] || 0) - v; });
    const largest = (o, n) => Object.entries(o).filter((x) => x[1] <= -20).sort((a, b) => a[1] - b[1]).slice(0, n);
    const fact = (value, what) => el("div", {}, el("dt", { textContent: what }), el("dd", { textContent: value }));
    box.replaceChildren(
      el("p", { className: "big", textContent: num(about(r.riders)) }),
      el("p", { className: "note", textContent: `riders a year. When ${T.n} real routes were taken away and predicted, half carried between ${T.low.toFixed(1)} and ${T.high.toFixed(1)} times the estimate. Here that means ${num(about(r.riders * T.low))} to ${num(about(r.riders * T.high))}, and it could fall outside.` }),
      el("dl", { className: "totals" },
        fact((r.riders / r.trips).toFixed(1), "riders per bus trip"), fact(r.load.toFixed(1), "people on board, on average"),
        fact(num(about(r.riders - bus)), "riders new to buses"), fact(`$${num(about(r.revenue))}`, "fares a year"),
        fact(cash(r.fare), `fare, end to end`), fact(`$${(r.revenue / r.trips / r.miles).toFixed(2)}`, `fares per bus-mile. Costs run about $${M.fares.cost.toFixed(2)}`)),
      el("p", { className: "verdict", textContent: verdict(r.load) }), gauge(r.load),
      r.full ? el("p", { className: "note", textContent: "Some buses would be full, so riders are held to 50 seats. More buses a day would carry more people." }) : "",
      ...priceTable(r), ...against(r.ends, r),
      ...changes("How these riders would travel without it", "Trips a year",
        [["By car", car], ["On other buses", bus], ["Wouldn't travel", made], ["By air", air], ["By train", rail]].filter((x) => x[1] >= 0.5).sort((a, b) => b[1] - a[1]), (v) => num(about(v))),
      ...changes("Change by company", "Riders a year lost to the new route", largest(who, 7), (v) => signed(-about(-v), num)),
      ...changes("Routes most affected", "Riders a year, by the route that carries them furthest now", largest(lost, 8), (v) => signed(-about(-v), num)));
  }

  // -------------------------------------------------------------- suggested routes
  const list = M.corridors, score = { net: (o) => o.net, air: (o) => o.air, rev: (o) => o.rev, riders: (o) => o.riders };
  function load(o) {
    route = { name: o.full.length > 2 ? `${o.n} via ${o.full[Math.floor(o.full.length / 2)].split(",")[0]}` : o.n, kind: "coach", perday: 2, days: 7, fare: 1, stops: o.r.map((s) => [...s]) };
    edited(); fit(); estimate();
  }
  function drawOpps() {
    const by = $("rank").value, f = score[by];
    $("oppUnit").textContent = `Picked from ${list[0].tested} routes tested, two buses a day each way at today's typical fare, for the most people who don't take a bus now, or who would otherwise fly. ${{ net: "People on board, on average, new to buses.", air: "Riders a year who would otherwise fly.", rev: "Fares collected per bus-mile.", riders: "Riders a year." }[by]}`;
    $("opps").replaceChildren(...[...list].sort((a, b) => f(b) - f(a)).slice(0, allOpps ? undefined : 6).map((o, i) => {
      const b = el("button", { type: "button" }, el("span", { className: "n", textContent: i + 1 }),
        el("span", {}, o.n, el("small", { textContent: `via ${o.full.slice(1, -1).map((x) => x.split(",")[0]).join(", ")}` }), el("small", { textContent: `${num(about(o.riders))} riders at $${o.fare} end to end: ${num(about(o.taken))} from other buses, ${num(about(o.air))} from planes` })),
        el("b", { textContent: by === "net" ? f(o).toFixed(0) : by === "rev" ? `$${f(o).toFixed(2)}` : num(about(f(o))) }));
      b.addEventListener("click", () => { track("analyzer_corridor_open", { corridor: o.n }); load(o); $("content").scrollTop = 0; });
      return el("li", {}, b);
    }));
    $("moreOpps").textContent = allOpps ? "Show the top 6" : `Show all ${list.length}`;
  }

  // -------------------------------------------------------------- a link that rebuilds the route
  const toHash = () => `#r=${[route.kind, route.perday, route.days, ...(route.fare === 1 ? [] : [route.fare]), ...route.stops.map((s) => `${s[1].toFixed(4)},${s[2].toFixed(4)}`)].join("~")}~${encodeURIComponent(route.name)}`;
  const whole = (v, low, high, other) => { const x = Math.round(+v); return Number.isFinite(x) && x ? Math.max(low, Math.min(high, x)) : other; };
  function fromHash(hash) {
    const part = hash.slice(3).split("~");
    if (part.length < 6 || !["coach", "express"].includes(part[0])) return null;
    let fare = 1;
    if (!part[3].includes(",")) { fare = Math.max(0.5, Math.min(3, Math.round(20 * part.splice(3, 1)[0]) / 20 || 1)); if (part.length < 6) return null; }
    const at = part.slice(3, -1).map((p) => p.split(",").map(Number));
    if (at.length > 25 || at.some((p) => p.length !== 2 || !p.every(Number.isFinite))) return null;
    let name = "Shared route";
    try { name = decodeURIComponent(part.at(-1)).slice(0, 80) || name; } catch { /* a cut-off link */ }
    return { name, kind: part[0], perday: whole(part[1], 1, 24, 2), days: whole(part[2], 1, 7, 7), fare, at };
  }
  // Every bus stop, and every town more than 12 miles from one.
  const away = (a, b) => 69.05 * Math.hypot((a[1] - b[1]) * Math.cos(a[2] * Math.PI / 180), a[2] - b[2]);
  const stops = M.nodes.map((s, i) => [i, s[1], s[2], s[3], s[0]]);
  places.forEach((p, i) => { const s = [-1, p[1], p[2], i, p[0]]; if (!M.nodes.some((n) => away(s, n) < 12)) stops.push(s); });
  function nearest([x, y]) {
    let best = Infinity, stop = null;
    const here = [0, x, y];
    for (const s of stops) { const d = away(here, s); if (d < best) { best = d; stop = s; } }
    return { stop, miles: best };
  }

  // -------------------------------------------------------------- controls
  const HINT = "Tap or click the map to place stops. Each one snaps to the nearest bus stop or town.";
  const popup = new maplibregl.Popup({ closeButton: false, closeOnClick: false, maxWidth: "300px", offset: 12 });
  map.on("click", (e) => {
    if (!visible) return;
    const { stop, miles } = nearest([e.lngLat.lng, e.lngLat.lat]);
    if (miles > 40) { $("hint").textContent = "No town near there. Place stops in the lower 48 states."; return; }
    if (route.stops.at(-1)?.[4] === stop[4] && route.stops.at(-1)?.[1] === stop[1]) return;
    if (route.stops.length >= 25) { $("hint").textContent = "A route can have up to 25 stops."; return; }
    $("hint").textContent = HINT;
    if (!route.stops.length && list.some((o) => route.name.startsWith(o.n))) route.name = "New route";
    route.stops.push(stop);
    popup.remove();
    edited();
  });
  map.on("mousemove", (e) => {
    if (!visible) return;
    const { stop, miles } = nearest([e.lngLat.lng, e.lngLat.lat]), close = miles < 40;
    map.getSource("np-hover").setData(close ? point([stop[1], stop[2]], {}) : empty);
    const ids = [...new Set(map.queryRenderedFeatures([[e.point.x - 3, e.point.y - 3], [e.point.x + 3, e.point.y + 3]], { layers: ["np-network"] }).map((f) => f.properties.id))];
    if (!close) return void popup.remove();
    popup.setLngLat([stop[1], stop[2]]).setDOMContent(el("div", { className: "pop" }, el("h3", { textContent: stop[4] }), stop[4] === places[stop[3]][0] ? "" : el("p", { textContent: places[stop[3]][0] }),
      ...ids.slice(0, 4).map((i) => network[i]).map((r) => el("p", {}, el("b", { textContent: r.rail ? `Amtrak ${r.name}` : `${r.operator}: ${r.name}` }), ` ${num(r.riders)} riders a year${r.rail || r.count ? "" : " (estimate)"}${r.rail ? "" : `, ${daily(r.weekly)}`}`)),
      ids.length > 4 ? el("p", { textContent: `and ${ids.length - 4} more routes` }) : null)).addTo(map);
  });
  map.getCanvas().addEventListener("mouseleave", () => { popup.remove(); map.getSource("np-hover").setData(empty); });

  $("undo").addEventListener("click", () => { route.stops.pop(); edited(); });
  $("clear").addEventListener("click", () => { route = { ...route, name: "New route", stops: [] }; edited(); });
  $("run").addEventListener("click", () => { track("analyzer_estimate_start", { route_type: route.kind }); estimate(); $("content").scrollTop = 0; });
  $("rname").addEventListener("input", (e) => { route.name = e.target.value; });
  $("kind").addEventListener("change", (e) => { route.kind = e.target.value; edited(); });
  $("perday").addEventListener("change", (e) => { route.perday = whole(e.target.value, 1, 24, 2); edited(); });
  $("days").addEventListener("change", (e) => { route.days = whole(e.target.value, 1, 7, 7); edited(); });
  $("fare").addEventListener("input", (e) => { route.fare = +e.target.value; drawFare(); });
  $("fare").addEventListener("change", (e) => { route.fare = +e.target.value; edited(); estimate(); });
  $("zones").addEventListener("change", (e) => { layer = e.target.value; drawZones(); });
  $("rank").addEventListener("change", drawOpps);
  $("moreOpps").addEventListener("click", () => { allOpps = !allOpps; drawOpps(); });
  $("share").addEventListener("click", async () => {
    const url = `${location.origin}${location.pathname}${toHash()}`;
    history.replaceState(null, "", toHash());
    track("analyzer_route_share", { route_type: route.kind });
    let said = "Link copied";
    try { await navigator.clipboard.writeText(url); } catch { said = "The link is in the address bar"; }
    $("share").textContent = said;
    setTimeout(() => { $("share").textContent = "Copy a link to this route"; }, 2500);
  });

  $("flows").append(...M.flows.map(([a, b, all, share]) => el("tr", {}, el("td", { textContent: `${a} – ${b}` }), el("td", { textContent: `${(all / 1e6).toFixed(1)} million` }), el("td", { textContent: `${(100 * share).toFixed(share < 0.001 ? 2 : 1)}%` }))));
  const F = M.fit;
  $("trust").append(...[
    "This is an estimate for comparing ideas, not a forecast to plan service on.",
    `The hardest test: ${T.n} real state-supported routes were taken off the map and predicted as if they were new, with their whole state's counts hidden. ${pc(T.within2)} came out within a factor of two, and the typical miss was a factor of ${T.typical.toFixed(1)}. Remote rural routes tended to come out too low, and routes near big cities too high.`,
    "Private bus companies publish no riders, so their estimates rest on three rules. They follow the same travel patterns as the state routes. No bus carries more people than its 50 seats. And Greyhound and FlixBus together are pulled toward two reported figures: passengers per bus-mile in 2025, and 26 people on board in 2004. " + `The model ends up ${pc(1 - F.fleetPax / 0.1108)} short of the first and ${pc(1 - F.fleetLoad / T.greyhound)} short of the second.`,
    `A check the model never saw: Greyhound's Chicago station was reported to serve about 500,000 passengers a year. The model gives ${num(about(T.chicago))}.`,
    `Trains: the model matches ${519 - M.stationsOff} of 519 Amtrak stations within about 8%. With stations hidden, the typical miss was a factor of ${T.rail.hidden.typical.toFixed(1)}. Route totals it was not shown came out within a typical factor of ${F.railRoutesUnseen.typical.toFixed(1)}.`,
    `Air: city pairs hidden from the model came out within a typical factor of ${T.air.hidden.typical.toFixed(1)}.`,
    `How it works: a base model of travel by population, distance, time and frequency is corrected one miss at a time until every count is matched, ${num(M.atoms[0] + M.atoms[1] + M.atoms[2])} corrections in all. After each one, the earlier corrections are solved again so they stay matched.`,
    `Fares: today's bus fare follows Virginia Breeze's published fares by distance, set so the average Greyhound and FlixBus rider pays ${`$${M.fares.flix.toFixed(2)}`}, their owner's reported fares per passenger in 2025. Train fares follow Amtrak's 2025 revenue and riders by route. Airfares are from the BTS Consumer Airfare Report. Costs per bus-mile are what Greyhound and FlixBus spent in 2025, before depreciation, interest and tax.`,
    "Response to fares: a 10% rise at every company costs buses about 7% of their riders, from a national travel study (Morrison and Winston, 1985). A rise on one route costs it more, because riders can move to other buses.",
    `From planes to buses: a flier moves when the money saved is worth more to them than the extra hours. Values of an hour are spread like U.S. incomes around the federal figure for air travel. How many would consider a bus comes from four surveys of bus riders. With each survey left out in turn, the model put ${T.surveys.map((s) => pc(s[1])).join(", ")} of riders as would-be fliers. The surveys said ${T.surveys.map((s) => pc(s[2])).join(", ")}: Michigan state routes, Greyhound in the Midwest, discount buses in the Midwest, and discount buses in the Northeast. So former fliers look too low on rural routes and somewhat high between big cities.`,
    "Fares far from today's are beyond what the studies measured. The surveys date from 2010 and 2011.",
    `One route could not be matched: ${F.busOff.map(([n, a, y]) => `${n.replace("Outrider ", "")} carries about ${num(about(a))} riders and the model finds ${num(about(y))}`).join("; ")}, because its small mountain towns are grouped with bigger places.`,
    "College calendars, borders and trips under 30 miles are not in the model. Air trips on city pairs without a published fare are estimates. New routes can't reach Canada or Mexico.",
    "Suggested routes are the best of hundreds, so expect them to run a little high. Each was estimated twice, with and without the travel survey, and ranked by the lower answer. Many riders on them would come from buses already running.",
    "Lines are drawn straight between stops. Miles and times follow real roads. Riders who change from another bus to the new route are counted on the new route only.",
    "The model runs in your browser, not on our server.",
  ].map((t) => el("li", { textContent: t })));

  // -------------------------------------------------------------- open on a shared route, or an example
  drawOpps();
  const shared = location.hash.startsWith("#r=") ? fromHash(location.hash) : null;
  if (shared) {
    route = { name: shared.name, kind: shared.kind, perday: shared.perday, days: shared.days, fare: shared.fare, stops: [] };
    for (const at of shared.at) { const { stop, miles } = nearest(at); if (miles < 40 && route.stops.at(-1) !== stop) route.stops.push(stop); }
    edited(); estimate();
  } else load(list[0]);

  return {
    show(on) {
      visible = on;
      LAYERS.forEach((id) => map.setLayoutProperty(id, "visibility", on ? "visible" : "none"));
      if (!on) popup.remove(); else if (route.stops.length) fit();
    },
  };
}
