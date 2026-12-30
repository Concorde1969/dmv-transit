// Long-distance travel in the lower 48: riders at Amtrak stations, on Amtrak and intercity bus
// routes and at bus stops, and trips between cities by air and car. Everything drawn is in
// data/map.json, built by ridership_analysis/national/scripts/h_export.py. The "Try a new route"
// tab is planner.js, loaded the first time it is opened.
import * as ML from "/static/map/vendor/maplibre-gl.mjs";

const maplibregl = ML.default || ML;
const ORIGIN = location.origin;
const $ = (id) => document.getElementById(id);
const phone = matchMedia("(max-width: 720px)");
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const COLOR = { train: css("--train"), bus: css("--bus"), count: css("--count"), air: css("--air"), car: css("--car") };
const num = (v) => Math.round(v).toLocaleString("en-US");
const short = (v) => (v >= 1e9 ? `${(v / 1e9).toFixed(1)} billion` : v >= 1e7 ? `${Math.round(v / 1e6)} million` : v >= 1e6 ? `${(v / 1e6).toFixed(1)} million` : num(v));
const pct = (v) => `${v < 0 ? "−" : "+"}${Math.abs(v).toFixed(0)}%`;

// Text only ever goes in as text, never as HTML.
function el(tag, props = {}, ...kids) {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids.filter((k) => k != null && k !== ""));
  return e;
}

// ---------------------------------------------------------------- data
const data = await fetch("data/map.json").then((r) => (r.ok ? r.json() : Promise.reject(r.status))).catch(() => null);
if (!data) {
  $("content").replaceChildren(el("p", { className: "failed", textContent: "The travel data didn't load. Reload the page to try again." }));
  throw new Error("map.json did not load");
}
// Circle area and line width both follow riders a year. Stations and bus stops share a scale, and so do all routes.
const radius = (v) => Math.max(1.8, 34 * Math.sqrt(v / 13e6));
const width = (v) => 0.7 + 9 * Math.sqrt(v / 14e6);
const ZOOMS = [[3, 0.5], [5, 0.85], [8, 1.4], [12, 2]];            // zoom, size multiplier
const scaled = (prop, add = 0) => ["interpolate", ["linear"], ["zoom"], ...ZOOMS.flatMap(([z, k]) => [z, ["*", k, ["+", add, ["get", prop]]]])];
function sizeAt(zoom) {
  if (zoom <= ZOOMS[0][0]) return ZOOMS[0][1];
  for (let i = 1; i < ZOOMS.length; i++) {
    const [z0, k0] = ZOOMS[i - 1], [z1, k1] = ZOOMS[i];
    if (zoom <= z1) return k0 + (k1 - k0) * (zoom - z0) / (z1 - z0);
  }
  return ZOOMS.at(-1)[1];
}
const lines = (path) => path.split(";").map((l) => l.split(",").map((p) => p.split(" ").map(Number)));
// A gentle curve between two cities, so nobody reads it as a road or a flight path.
function curve([x0, y0], [x1, y1]) {
  const mx = (x0 + x1) / 2 - (y1 - y0) * 0.14, my = (y0 + y1) / 2 + (x1 - x0) * 0.11, out = [];
  for (let i = 0; i <= 20; i++) { const t = i / 20, a = (1 - t) ** 2, b = 2 * t * (1 - t), c = t * t; out.push([a * x0 + b * mx + c * x1, a * y0 + b * my + c * y1]); }
  return [out];
}
const perBus = (r) => r.v / (r.w * 2 * 365 / 7);
const daily = (w) => (w >= 13 ? `${num(w / 7)} a day each way` : w >= 6.5 ? "1 a day each way" : `${Math.max(1, Math.round(w))} a week each way`);

const stationItems = data.stations.map((s) => {
  const was = s.h["2019"], last = s.h["2024"];
  return { name: s.n, detail: "Amtrak station, fiscal 2025", riders: s.v, at: s.at,
    facts: [[num(s.v), "people got on or off"], last ? [pct(100 * (s.v / last - 1)), "from 2024"] : null, was ? [pct(100 * (s.v / was - 1)), "from 2019"] : null].filter(Boolean) };
});
const railItems = data.rail.filter((r) => r.p).map((r) => ({ name: r.n, detail: "Amtrak route, fiscal 2025", riders: r.v, path: lines(r.p), note: r.note, facts: [[num(r.v), "trips"], [daily(r.w), "on the timetable"]] }));
const busItems = data.bus.filter((r) => r.p).map((r) => ({
  name: r.n, detail: r.o, operator: r.o, riders: r.v, path: lines(r.p), count: r.c, weekly: r.w,
  facts: r.v ? [[num(r.v), r.c ? "riders a year, published count" : "riders a year (estimate)"], [daily(r.w), "on the timetable"], [perBus(r).toFixed(perBus(r) < 10 ? 1 : 0), `riders per bus trip${r.c ? "" : " (estimate)"}`]] : [["Under 50", "long-distance riders a year (estimate)"], [daily(r.w), "on the timetable"]],
  note: r.c ? `${r.src}, ${r.yr}` : r.full ? "The model fills every seat for the whole trip here, so read this as the most the route could carry." : "", full: r.full || 0,
}));
const stopItems = data.stops.filter((s) => s.v > 0).map((s) => ({ name: s.n, detail: s.o.join(", "), riders: s.v, at: s.at, facts: [[num(s.v), "people get on or off a year (estimate)"], [num(s.w), "buses a week"]] }));
const airItems = data.air.map((a) => ({ name: `${a.a} – ${a.b}`, detail: "Air travel, October 2024 to September 2025", riders: a.v, path: curve(a.p, a.q),
  facts: [[num(a.v), "passengers, both directions"], [`$${a.f}`, "average one-way fare"], [num(a.mi), "miles apart"]], note: "Where trips start and end, on any airline and any connection. Not a flight path." }));
const carItems = data.cars.map((c) => ({ name: `${c.a} – ${c.b}`, detail: "Car trips a year (estimate)", riders: c.v, path: curve(c.p, c.q), facts: [[short(c.v), "car trips, both directions"], [num(c.mi), "miles by road"]] }));
const KINDS = {
  station: { items: stationItems, unit: "People getting on or off in fiscal 2025" },
  rail: { items: railItems, unit: "Trips in fiscal 2025" },
  bus: { items: busItems, unit: "Riders a year. Estimates, except state-supported routes with published counts" },
  stop: { items: stopItems, unit: "People getting on or off a year. Estimates" },
  air: { items: airItems, unit: "Passengers between two cities, October 2024 to September 2025" },
  car: { items: carItems, unit: "Car trips a year over 100 miles. Estimates" },
};
for (const k of Object.values(KINDS)) {
  k.items.sort((a, b) => b.riders - a.riders);
  k.items.forEach((item, id) => { item.id = id; });
}
const mostAir = airItems[0].riders, mostCar = carItems[0].riders;
const SIZE = { station: radius, stop: radius, rail: width, bus: width, air: (v) => 0.4 + 6 * Math.sqrt(v / mostAir), car: (v) => 0.4 + 6 * Math.sqrt(v / mostCar) };
const collection = (kind) => ({
  type: "FeatureCollection",
  features: KINDS[kind].items.map((i) => ({
    type: "Feature", id: i.id,
    geometry: i.path ? { type: "MultiLineString", coordinates: i.path } : { type: "Point", coordinates: i.at },
    properties: { id: i.id, name: i.name, label: `${i.name.replace(/, [A-Z][A-Za-z ]+$/, "")}\n${num(i.riders)}`, riders: i.riders, size: SIZE[kind](i.riders), operator: i.operator || "", count: i.count || 0 },
  })),
});

// ---------------------------------------------------------------- map
function mapStyle() {       // the main site's look: chat/static/app.js, initMap()
  maplibregl.addProtocol("pmtiles", new pmtiles.Protocol().tile);
  const flavor = {
    ...basemaps.namedFlavor("light"),
    background: "#B4D9D3", earth: "#EEF2EB", water: "#B4D9D3",
    park_a: "#D4E6D2", park_b: "#C9DFC6", wood_a: "#D4E6D2", wood_b: "#C9DFC6",
    buildings: "#DDE3DA", pedestrian: "#E8EDE5",
  };
  return {
    version: 8,
    glyphs: `${ORIGIN}/static/map/fonts/{fontstack}/{range}.pbf`,
    sprite: `${ORIGIN}/static/map/sprites/light`,
    sources: {
      protomaps: {
        type: "vector", url: `pmtiles://${ORIGIN}/tiles/us.pmtiles`,
        attribution: '<a href="https://protomaps.com">Protomaps</a> &copy; <a href="https://openstreetmap.org/copyright">OpenStreetMap</a>',
      },
    },
    layers: basemaps.layers("protomaps", flavor, { lang: "en" }).filter((l) => l.id !== "pois" && !l.id.startsWith("landcover")),
  };
}

const panel = $("panel");
function padding() {
  const box = panel.getBoundingClientRect();
  return phone.matches
    ? { top: 20, left: 20, right: 20, bottom: Math.min(innerHeight * 0.6, innerHeight - box.top) + 20 }
    : { top: 30, bottom: 30, right: 60, left: box.right + 30 };
}
const START = [[-124.6, 25], [-67, 49.2]];
const map = new maplibregl.Map({
  container: "map", style: mapStyle(), bounds: START, fitBoundsOptions: { padding: padding() },
  minZoom: phone.matches ? 1.5 : 2.5, maxZoom: 13, maxBounds: phone.matches ? [[-175, -60], [-20, 75]] : [[-150, 14], [-45, 60]],
  attributionControl: { compact: true }, dragRotate: false, pitchWithRotate: false,
});
map.touchZoomRotate.disableRotation();
map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "bottom-right");
window.analyzerMap = map;

const LAYERS = { station: ["station", "station-label"], rail: ["rail", "rail-hit", "rail-on"], bus: ["bus", "bus-hit", "bus-on"], stop: ["stop", "stop-label"], air: ["air", "air-hit", "air-on"], car: ["car", "car-hit", "car-on"] };
const LINES = ["rail", "bus", "air", "car"];
const shown = { station: true, rail: true, bus: true, stop: true, air: false, car: false };
let mode = "ridership", ready = false;     // or "routes": planner.js then owns clicks on the map

map.on("load", () => {
  const firstLabel = map.getStyle().layers.find((l) => l.type === "symbol")?.id;   // place names stay on top
  const round = { "line-cap": "round", "line-join": "round" };
  for (const kind of Object.keys(KINDS)) map.addSource(kind, { type: "geojson", data: collection(kind) });
  const lineLayer = (kind, color, opacity) => {
    map.addLayer({ id: kind, type: "line", source: kind, layout: { ...round, "line-sort-key": ["+", ["*", 1e9, ["get", "count"]], ["get", "riders"]] }, paint: { "line-color": color, "line-opacity": opacity, "line-width": scaled("size") } }, firstLabel);
    map.addLayer({ id: `${kind}-on`, type: "line", source: kind, layout: round, filter: ["==", ["get", "id"], -1], paint: { "line-color": "#0F7368", "line-width": scaled("size", 2.5) } }, firstLabel);
    map.addLayer({ id: `${kind}-hit`, type: "line", source: kind, layout: round, paint: { "line-color": "#000", "line-opacity": 0, "line-width": 10 } }, firstLabel);
  };
  lineLayer("car", COLOR.car, 0.4);
  lineLayer("air", COLOR.air, 0.35);
  lineLayer("bus", ["case", ["==", ["get", "count"], 1], COLOR.count, COLOR.bus], 0.55);
  lineLayer("rail", COLOR.train, 0.7);
  const circle = (id, color, opacity) => map.addLayer({ id, type: "circle", source: id, layout: { "circle-sort-key": ["-", 0, ["get", "riders"]] },
    paint: { "circle-color": color, "circle-opacity": opacity, "circle-radius": scaled("size"), "circle-stroke-color": "#fff", "circle-stroke-width": ["interpolate", ["linear"], ["zoom"], 3, 0.3, 7, 1.25] } });
  circle("stop", COLOR.bus, 0.75);
  circle("station", COLOR.train, 0.85);
  // Names with their riders. The busiest win when there isn't room for all.
  const label = (id, minzoom) => map.addLayer({ id: `${id}-label`, type: "symbol", source: id, minzoom,
    layout: { "text-field": ["get", "label"], "text-font": ["Noto Sans Medium"], "text-size": 12, "text-line-height": 1.15,
      "text-variable-anchor": ["left", "right", "top", "bottom"], "text-justify": "auto",
      "text-radial-offset": ["interpolate", ["linear"], ["zoom"], ...ZOOMS.flatMap(([z, k]) => [z, ["+", 0.4, ["*", k / 12, ["get", "size"]]]])],
      "symbol-sort-key": ["-", 0, ["get", "riders"]] },
    paint: { "text-color": id === "stop" ? "#4A5651" : "#1B2621", "text-halo-color": "#FAFBF6", "text-halo-width": 1.8 } });
  label("stop", 6.5);
  label("station", 5.5);
  ready = true;
  applyLayers();
  drawKey();
});

function applyLayers() {
  if (!ready) return;
  for (const [kind, ids] of Object.entries(LAYERS)) ids.forEach((id) => map.setLayoutProperty(id, "visibility", mode === "ridership" && shown[kind] ? "visible" : "none"));
  const op = $("operator").value, filter = op ? ["==", ["get", "operator"], op] : null;
  map.setFilter("bus", filter);
  map.setFilter("bus-hit", filter);
}

// ---------------------------------------------------------------- what's under the pointer
const popup = new maplibregl.Popup({ closeButton: false, closeOnClick: false, maxWidth: "310px", offset: 10 });
let pinned = null;          // the clicked popup stays until closed or another click
function highlight(kind, id) { if (ready) for (const k of LINES) map.setFilter(`${k}-on`, ["==", ["get", "id"], k === kind ? id : -1]); }

function card(item) {
  return el("div", { className: "pop" }, el("h3", { textContent: item.name }),
    item.detail ? el("p", { textContent: item.detail }) : null,
    ...item.facts.map(([n, what]) => el("p", {}, el("b", { textContent: n }), ` ${what}`)),
    item.note ? el("p", { textContent: item.note }) : null);
}
const LISTS = { rail: ["Amtrak routes here", "Trips in fiscal 2025, whole route"], bus: ["bus routes here", "Riders a year, whole route. Estimates unless marked"], air: ["city pairs here", "Air passengers a year"], car: ["city pairs here", "Car trips a year (estimates)"] };
function several(kind, items) {   // more than one line in the same place
  const first = items.slice(0, 7), [title, unit] = LISTS[kind];
  return el("div", { className: "pop" }, el("h3", { textContent: `${items.length} ${title}` }), el("p", { textContent: unit }),
    el("ul", {}, ...first.map((i) => el("li", {}, kind === "bus" ? `${i.operator}: ${i.name}` : i.name, el("b", { textContent: `${kind === "car" ? short(i.riders) : num(i.riders)}${kind === "bus" && i.count ? " (count)" : ""}` })))),
    items.length > first.length ? el("p", { textContent: `and ${items.length - first.length} more` }) : null);
}
function under(point) {
  const reach = phone.matches ? 8 : 3;
  const box = [[point.x - reach, point.y - reach], [point.x + reach, point.y + reach]];
  for (const kind of ["station", "stop"]) {
    const hits = shown[kind] ? map.queryRenderedFeatures(box, { layers: [kind] }) : [];
    if (hits.length) {      // the nearest center, since circles overlap in big cities
      const near = (f) => { const p = map.project(f.geometry.coordinates); return Math.hypot(p.x - point.x, p.y - point.y); };
      const item = KINDS[kind].items[hits.reduce((a, b) => (near(b) < near(a) ? b : a)).properties.id];
      return { at: item.at, node: card(item) };
    }
  }
  for (const kind of ["air", "car", "rail", "bus"]) {
    if (!shown[kind]) continue;
    const ids = [...new Set(map.queryRenderedFeatures(kind === "rail" || kind === "bus" ? point : box, { layers: [`${kind}-hit`] }).map((f) => f.properties.id))].sort((a, b) => a - b);
    if (!ids.length) continue;
    const items = ids.map((i) => KINDS[kind].items[i]);
    return { at: null, node: items.length > 1 ? several(kind, items) : card(items[0]), kind, id: ids.length === 1 ? ids[0] : -1 };
  }
  return null;
}
function unpin() { const p = pinned; pinned = null; p?.remove(); highlight(null); }
function pin(at, node, kind, id) {
  unpin();
  popup.remove();
  const p = new maplibregl.Popup({ closeOnClick: false, maxWidth: "310px", offset: 10 }).setLngLat(at).setDOMContent(node).addTo(map);
  p.on("close", () => { if (pinned === p) { pinned = null; highlight(null); } });
  pinned = p;
  highlight(kind, id);
  if (map.isMoving()) map.once("moveend", () => reveal(p)); else reveal(p);
}
// Move the map just enough that the popup isn't cut off by the panel or the window.
function reveal(p) {
  if (pinned !== p) return;
  const b = p.getElement().getBoundingClientRect(), box = panel.getBoundingClientRect(), left = phone.matches ? 8 : box.right + 8, bottom = (phone.matches ? box.top : innerHeight) - 8;
  const dx = Math.min(0, b.left - left) || Math.max(0, b.right + 8 - innerWidth), dy = Math.max(0, b.bottom - bottom) || Math.min(0, b.top - 8);
  if (dx || dy) map.panBy([dx, dy], { duration: reduceMotion ? 0 : 300 });
}
map.on("mousemove", (e) => {
  if (mode !== "ridership" || !ready) return;
  const hit = under(e.point);
  map.getCanvas().style.cursor = hit ? "pointer" : "";
  if (pinned) return;
  if (!hit) { popup.remove(); highlight(null); return; }
  popup.setLngLat(hit.at || e.lngLat).setDOMContent(hit.node).addTo(map);
  highlight(hit.kind, hit.id);
});
map.getCanvas().addEventListener("mouseleave", () => { popup.remove(); if (!pinned) highlight(null); });
map.on("click", (e) => {
  if (mode !== "ridership" || !ready) return;
  const hit = under(e.point);
  if (hit) pin(hit.at || e.lngLat, hit.node, hit.kind, hit.id); else unpin();
});

// ---------------------------------------------------------------- panel
$("operator").append(...[...new Set(busItems.map((b) => b.operator))].sort((a, b) => a.localeCompare(b)).map((o) => el("option", { textContent: o })));
document.querySelectorAll("[data-layer]").forEach((box) => {
  box.checked = shown[box.dataset.layer];
  box.addEventListener("change", () => { shown[box.dataset.layer] = box.checked; popup.remove(); unpin(); applyLayers(); });
});
$("operator").addEventListener("change", () => { show("bus"); $("topKind").value = "bus"; popup.remove(); unpin(); applyLayers(); drawTop(); });
function show(kind) {
  shown[kind] = true;
  document.querySelector(`[data-layer="${kind}"]`).checked = true;
  applyLayers();
}

function drawKey() {
  const k = sizeAt(map.getZoom());
  $("key").replaceChildren(...[[1e5, "100,000"], [1e6, "1 million"], [5e6, "5 million"]].map(([v, text]) => {
    const i = el("i");
    i.style.width = i.style.height = `${Math.max(4, 2 * k * radius(v))}px`;
    return el("span", {}, i, text);
  }));
}
map.on("zoomend", drawKey);

$("totals").append(...data.totals.map(([what, v]) => el("div", {}, el("dt", { textContent: what }), el("dd", { textContent: short(v) }))));

let allTop = false;
function drawTop() {
  const kind = $("topKind").value, op = $("operator").value;
  const items = KINDS[kind].items.filter((i) => kind !== "bus" || !op || i.operator === op);
  $("topUnit").textContent = KINDS[kind].unit;
  $("top").replaceChildren(...items.slice(0, allTop ? undefined : 8).map((item, n) => {
    const b = el("button", { type: "button" }, el("span", { className: "n", textContent: n + 1 }),
      el("span", {}, item.name, kind === "bus" ? el("small", { textContent: `${item.operator}${item.count ? ", published count" : item.full ? ", at the seat limit" : ""}` }) : null),
      el("b", { textContent: kind === "car" ? short(item.riders) : num(item.riders) }));
    b.addEventListener("click", () => goTo(kind, item));
    return el("li", {}, b);
  }));
  $("more").hidden = items.length <= 8;
  $("more").textContent = allTop ? "Show the top 8" : `Show all ${num(items.length)}`;
}
$("topKind").addEventListener("change", () => { allTop = false; drawTop(); });
$("more").addEventListener("click", () => { allTop = !allTop; drawTop(); });

function goTo(kind, item) {
  if (!ready) return;
  show(kind);
  const move = { padding: padding(), duration: reduceMotion ? 0 : 900 };
  if (item.path) {
    const b = new maplibregl.LngLatBounds(), longest = item.path.reduce((x, y) => (y.length > x.length ? y : x));
    item.path.flat().forEach((p) => b.extend(p));
    map.fitBounds(b, { ...move, maxZoom: 10 });
    pin(longest[Math.floor(longest.length / 2)], card(item), kind, item.id);
  } else {
    map.fitBounds([item.at, item.at], { ...move, maxZoom: Math.max(map.getZoom(), 8.5) });
    pin(item.at, card(item));
  }
}

const most = Math.max(...data.years.map((y) => y[1]));
$("years").append(...data.years.map(([y, v]) => { const i = el("i", { title: `${y}: ${num(v)}` }); i.style.height = `${100 * v / most}%`; return i; }));
$("years").setAttribute("aria-label", `Amtrak trips: ${data.years.map(([y, v]) => `${y} ${short(v)}`).join(", ")}`);
const changes = data.yoy.map((s) => ({ ...s, pct: 100 * (s.b / s.a - 1) })), low = Math.min(0, ...changes.map((s) => s.pct)), high = Math.max(0, ...changes.map((s) => s.pct));
const x = (v) => 100 * (v - low) / (high - low);
$("yoy").style.setProperty("--zero", `${x(0)}%`);
$("yoy").append(...changes.map((s) => {
  const bar = el("i", { className: s.pct < 0 ? "down" : "" });
  bar.style.left = `${x(Math.min(0, s.pct))}%`;
  bar.style.width = `${Math.abs(x(s.pct) - x(0))}%`;
  return el("li", { title: `${num(s.a)} on and off in 2019, ${num(s.b)} in 2025` }, el("span", { textContent: s.n }), el("span", { className: "track" }, bar), el("b", { textContent: pct(s.pct) }));
}));
$("state").append(...busItems.filter((b) => b.count).map((r) => el("tr", {}, el("td", {}, r.name, el("small", { className: "note", textContent: ` ${r.operator}` })), el("td", { textContent: num(r.riders) }), el("td", { textContent: (r.riders / (r.weekly * 2 * 365 / 7)).toFixed(1) }))));
$("cost").append(...data.cost.rows.map(([mi, ...fares]) => el("tr", {}, el("td", { textContent: num(mi) }), ...fares.map((f) => el("td", { textContent: `$${num(f)}` })))));
$("costNote").textContent = `The average rider paid $${data.cost.amtrak.toFixed(2)} on Amtrak and about $${data.cost.bus.toFixed(2)} on Greyhound and FlixBus in 2025. Air trips on the listed city pairs averaged $${num(Math.round(data.cost.air))}.`;
$("about").append(...[
  "Amtrak station numbers count everyone getting on or off in fiscal 2025 (October 2024 to September 2025), so one trip counts at two stations. Route totals are trips, from Amtrak's fact sheet.",
  "Some Amtrak totals cover several trains. Northeast Regional includes the Virginia and Springfield trains. The Floridian includes the Silver Star and Capitol Limited it replaced.",
  "Private bus companies don't publish riders. Their routes, and every bus stop, are estimates from the model described under Try a new route. They cover trips of about 30 miles or more.",
  `On ${busItems.filter((b) => b.full).length} bus routes the model wants more riders than there are seats, so it stops at 50 on board. Those numbers are ceilings and are marked "at the seat limit".`,
  "Bus routes in orange have published counts from state agencies, for years between 2023 and 2025. Bustang Outrider and Oregon POINT numbers were read from charts, so they are rounded. Bustang's West, North and South lines were worked back from 2026 totals and growth rates.",
  "Air travel is from the U.S. DOT Consumer Airfare Report: the largest pairs of cities, October 2024 to September 2025. It counts where people start and finish, not which flights they take. A metropolitan area covers all its airports.",
  "Bus fares follow Virginia Breeze's published fares by distance, set to the average fare in Flix's audited 2025 report. That average assumes tickets make up the same share of revenue in North America as across the company. Train fares follow Amtrak's revenue, riders and passenger-miles by route for fiscal 2025, set to the BTS average fare (National Transportation Statistics table 3-18). Northeast Corridor trains cost about 1.9 times as much. Airfares are from the Consumer Airfare Report.",
  "Car trips combine the Federal Highway Administration's 2022 travel survey tables with a smooth estimate from population and road distance. The longest trips are scaled to its 2008 tables.",
  "Bus and train routes and timetables come from each operator's GTFS schedule feed, fall 2026. Where a feed has no path, the line runs straight between stops.",
  "Road distances: Saldanha, Road distances and trip duration matrix for USA counties (2024), CC BY 4.0, from OpenStreetMap roads.",
].map((t) => el("li", { textContent: t })));

// ---------------------------------------------------------------- tabs
const mapReady = new Promise((done) => (ready ? done() : map.on("load", () => done())));
let planner = null;
// Google Analytics: which tools are used, never the stops or name of a route someone draws.
const track = (name, about) => window.gtag?.("event", name, about);
async function setMode(next) {
  if (next === "routes" && mode !== next) track("analyzer_new_route_open");
  mode = next;
  for (const m of ["ridership", "routes"]) {
    $(`view-${m}`).hidden = m !== next;
    $(`tab-${m}`).setAttribute("aria-selected", String(m === next));
    $(`tab-${m}`).tabIndex = m === next ? 0 : -1;
  }
  $("sub").textContent = next === "routes" ? "Who would ride a new bus route" : "How people travel between cities";
  $("content").scrollTop = 0;
  popup.remove(); unpin(); applyLayers(); drawKey(); sizeSheet();
  map.getCanvas().style.cursor = next === "routes" ? "crosshair" : "";
  if (next === "routes" && !planner) {
    planner = import("./planner.js").then((m) => mapReady.then(() => m.start({ map, maplibregl, el, num, padding, reduceMotion, ZOOMS, busItems, railItems, daily, track })));
    planner.catch((e) => { console.error(e); planner = null; $("status").hidden = false; $("statusText").textContent = "The route model didn't load. Reload the page to try again."; });
  }
  planner?.then((p) => p.show(mode === "routes")).catch(() => {});
}
for (const m of ["ridership", "routes"]) {
  $(`tab-${m}`).addEventListener("click", () => { setMode(m); history.replaceState(null, "", m === "routes" ? "#new-route" : location.pathname); });
  $(`tab-${m}`).addEventListener("keydown", (e) => {
    if (!["ArrowLeft", "ArrowRight"].includes(e.key)) return;
    const other = $(m === "routes" ? "tab-ridership" : "tab-routes");
    other.focus(); other.click();
  });
}

// ---------------------------------------------------------------- phone sheet
function sizeSheet() { document.documentElement.style.setProperty("--sheet", phone.matches ? `${panel.offsetHeight}px` : "0px"); }
$("sheet").addEventListener("click", () => {
  const min = panel.classList.toggle("min");
  $("sheet").textContent = min ? "Show" : "Hide";
  $("sheet").setAttribute("aria-expanded", String(!min));
  sizeSheet();
});
addEventListener("resize", sizeSheet);
sizeSheet();
drawTop();
drawKey();
if (/^#(new-route|r=)/.test(location.hash)) setMode("routes");
