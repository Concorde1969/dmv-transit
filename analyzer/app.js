// DMV Transit Analyzer: August 2025 riders at each rail station, bus route and bikeshare
// dock, on the main site's map engine and basemap. All numbers are in data/demand.json,
// built by ridership_analysis/scripts/build_map_data.py. The "Try a new route" tab is planner.js,
// loaded the first time it is opened.
import * as ML from "/static/map/vendor/maplibre-gl.mjs";

const maplibregl = ML.default || ML;
const ORIGIN = location.origin;
const $ = (id) => document.getElementById(id);
const phone = matchMedia("(max-width: 720px)");
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const COLOR = { metro: css("--metro"), vre: css("--vre"), cabi: css("--cabi"), bus: css("--bus") };
const num = (v) => Math.round(v).toLocaleString("en-US");
const pct = (v, d = 1) => `${v < 0 ? "−" : "+"}${Math.abs(v).toFixed(d)}%`;

// Text only ever goes in as text, never as HTML.
function el(tag, props = {}, ...kids) {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids.filter((k) => k != null && k !== ""));
  return e;
}

// ---------------------------------------------------------------- data
const data = await fetch("data/demand.json").then((r) => (r.ok ? r.json() : Promise.reject(r.status))).catch(() => null);
if (!data) {
  $("content").replaceChildren(el("p", { className: "failed", textContent: "The ridership data didn't load. Reload the page to try again." }));
  throw new Error("demand.json did not load");
}

// Circle area and line width both follow riders. Metrorail and VRE share one scale.
const radius = (riders) => 17 * Math.sqrt(riders / 17500);
const ZOOMS = [[8, 0.5], [11, 1], [15, 2]];            // zoom, size multiplier
const scaled = (prop) => ["interpolate", ["linear"], ["zoom"], ...ZOOMS.flatMap(([z, k]) => [z, ["*", k, ["get", prop]]])];
function sizeAt(zoom) {
  if (zoom <= ZOOMS[0][0]) return ZOOMS[0][1];
  for (let i = 1; i < ZOOMS.length; i++) {
    const [z0, k0] = ZOOMS[i - 1], [z1, k1] = ZOOMS[i];
    if (zoom <= z1) return k0 + (k1 - k0) * (zoom - z0) / (z1 - z0);
  }
  return ZOOMS.at(-1)[1];
}
const line = (path) => path.split(";").map((p) => p.split(" ").map(Number));

// kind -> { items: [{ id, name, detail, riders, facts, at | path }], unit }
const metroItems = data.metrorail_stations.map((s) => ({
  name: s.station, detail: "Metrorail", riders: s.avg_weekday_entries, at: [s.lon, s.lat],
  facts: [[num(s.avg_weekday_entries), "entries on an average weekday"], [num(s.avg_weekend_entries), "on an average weekend day"]],
  note: { O: "Busiest in the morning: riders start here", D: "Busiest in the evening: riders come here", M: "" }[s.station_role[0]],
}));
const vreItems = data.vre_stations.map((s) => ({
  name: s.station, detail: s.line === "Both lines" ? "VRE, both lines" : `VRE ${s.line}${/line$/i.test(s.line) ? "" : " Line"}`,
  riders: s.avg_weekday_ons, at: [s.lon, s.lat],
  facts: [[num(s.avg_weekday_ons), "boardings on an average weekday"], [num(s.sum_on), "boarded in August"], [num(s.sum_off), "got off in August"]],
}));
const busItems = data.bus_routes.filter((r) => r.riders > 0).map((r) => ({
  name: `${r.operator} ${r.route}`, detail: r.route_name, operator: r.operator, riders: r.riders, path: line(r.path),
  facts: [[num(r.riders), r.operator === "DASH" ? "riders on an average day" : r.operator === "MTA" ? "riders on an average weekday (estimate)" : "riders on an average weekday"]],
}));
const cabiItems = data.cabi_docks.map((d) => ({
  name: d.station, detail: "Capital Bikeshare", riders: d.avg_daily_trip_ends, at: [d.lng, d.lat],
  facts: [[num(d.avg_daily_trip_ends), "trips a day started or ended here"], [num(d.trip_ends), "in August"]],
}));
const KINDS = {
  metro: { items: metroItems, unit: "Entries on an average weekday" },
  vre: { items: vreItems, unit: "Boardings on an average weekday" },
  bus: { items: busItems, unit: "Riders on an average weekday (DASH: average day; MTA: estimates)" },
  cabi: { items: cabiItems, unit: "Trips a day that started or ended at the dock" },
};
for (const k of Object.values(KINDS)) {
  k.items.sort((a, b) => b.riders - a.riders);
  k.items.forEach((item, id) => { item.id = id; });
}
const maxBus = busItems[0].riders, maxDock = cabiItems[0].riders;
const collection = (kind, size) => ({
  type: "FeatureCollection",
  features: KINDS[kind].items.map((i) => ({
    type: "Feature", id: i.id,
    geometry: i.path ? { type: "LineString", coordinates: i.path } : { type: "Point", coordinates: i.at },
    properties: { id: i.id, name: i.name, label: `${i.name}\n${num(i.riders)}`, riders: i.riders, size: size(i.riders), operator: i.operator || "" },
  })),
});

// ---------------------------------------------------------------- map
function mapStyle() {       // the main site's look: chat/static/app.js, initMap()
  maplibregl.addProtocol("pmtiles", new pmtiles.Protocol().tile);
  const flavor = {
    ...basemaps.namedFlavor("light"),
    background: "#E7EEE6", earth: "#EEF2EB", water: "#B4D9D3",
    park_a: "#D4E6D2", park_b: "#C9DFC6", wood_a: "#D4E6D2", wood_b: "#C9DFC6",
    buildings: "#DDE3DA", pedestrian: "#E8EDE5",
  };
  return {
    version: 8,
    glyphs: `${ORIGIN}/static/map/fonts/{fontstack}/{range}.pbf`,
    sprite: `${ORIGIN}/static/map/sprites/light`,
    sources: {
      protomaps: {
        type: "vector", url: `pmtiles://${ORIGIN}/tiles/dmv.pmtiles`,
        attribution: '<a href="https://protomaps.com">Protomaps</a> &copy; <a href="https://openstreetmap.org/copyright">OpenStreetMap</a>',
      },
    },
    // Shops and landmarks would compete with the stations.
    layers: basemaps.layers("protomaps", flavor, { lang: "en" }).filter((l) => l.id !== "pois"),
  };
}

const panel = $("panel");
function padding() {
  const box = panel.getBoundingClientRect();
  return phone.matches
    ? { top: 20, left: 20, right: 20, bottom: Math.min(innerHeight * 0.6, innerHeight - box.top) + 20 }
    : { top: 30, bottom: 30, right: 60, left: box.right + 30 };
}
const START = [[-77.46, 38.72], [-76.84, 39.16]];       // the Metrorail network
const map = new maplibregl.Map({
  container: "map", style: mapStyle(), bounds: START, fitBoundsOptions: { padding: padding() },
  minZoom: 7, maxZoom: 17, maxBounds: [[-78.4, 37.95], [-76.2, 39.6]],
  attributionControl: { compact: true }, dragRotate: false, pitchWithRotate: false,
});
map.touchZoomRotate.disableRotation();
map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "bottom-right");
window.analyzerMap = map;

const LAYERS = { metro: ["metro", "metro-label"], vre: ["vre", "vre-label"], bus: ["bus", "bus-hit", "bus-on"], cabi: ["cabi"] };
const shown = { metro: true, vre: true, bus: true, cabi: false };
let mode = "ridership";     // or "routes": planner.js then owns clicks on the map

map.on("load", () => {
  const firstLabel = map.getStyle().layers.find((l) => l.type === "symbol")?.id;   // place names stay on top
  const source = (id, features) => map.addSource(id, { type: "geojson", data: features });
  source("bus", collection("bus", (v) => 0.8 + 7 * Math.sqrt(v / maxBus)));
  source("cabi", collection("cabi", (v) => 1.5 + 5.5 * Math.sqrt(v / maxDock)));
  source("vre", collection("vre", (v) => Math.max(2.5, radius(v))));
  source("metro", collection("metro", (v) => Math.max(2.5, radius(v))));
  source("rail", { type: "FeatureCollection", features: data.rail_lines.map((r) => ({
    type: "Feature", properties: { system: r.system }, geometry: { type: "LineString", coordinates: line(r.path) } })) });

  const round = { "line-cap": "round", "line-join": "round" };
  map.addLayer({ id: "bus", type: "line", source: "bus", layout: { ...round, "line-sort-key": ["get", "riders"] },
    paint: { "line-color": COLOR.bus, "line-opacity": 0.5, "line-width": scaled("size") } }, firstLabel);
  map.addLayer({ id: "bus-on", type: "line", source: "bus", layout: round, filter: ["==", ["get", "id"], -1],
    paint: { "line-color": "#0F7368", "line-width": ["interpolate", ["linear"], ["zoom"], ...ZOOMS.flatMap(([z, k]) => [z, ["*", k, ["+", 2.5, ["get", "size"]]]])] } }, firstLabel);
  map.addLayer({ id: "bus-hit", type: "line", source: "bus", layout: round,
    paint: { "line-color": "#000", "line-opacity": 0, "line-width": 14 } }, firstLabel);
  map.addLayer({ id: "rail-metro", type: "line", source: "rail", layout: round, filter: ["==", ["get", "system"], "Metrorail"],
    paint: { "line-color": COLOR.metro, "line-width": 1.5 } }, firstLabel);
  map.addLayer({ id: "rail-vre", type: "line", source: "rail", filter: ["==", ["get", "system"], "VRE"],
    paint: { "line-color": COLOR.vre, "line-width": 1.5, "line-dasharray": [3, 2] } }, firstLabel);
  const circle = (id, opacity) => map.addLayer({ id, type: "circle", source: id, layout: { "circle-sort-key": ["-", 0, ["get", "riders"]] },
    paint: { "circle-color": COLOR[id], "circle-opacity": opacity, "circle-radius": scaled("size"), "circle-stroke-color": "#fff", "circle-stroke-width": id === "cabi" ? 0.5 : 1.25 } });
  circle("cabi", 0.8);
  circle("vre", 0.85);
  circle("metro", 0.85);
  // Station names with their riders. The busiest win when there isn't room for all.
  const label = (id, minzoom) => map.addLayer({ id: `${id}-label`, type: "symbol", source: id, minzoom,
    layout: { "text-field": ["get", "label"], "text-font": ["Noto Sans Medium"], "text-size": 12, "text-line-height": 1.15,
      "text-variable-anchor": ["left", "right", "top", "bottom"], "text-justify": "auto",
      // Just outside the circle, whatever its size (in ems of the 12 px text).
      "text-radial-offset": ["interpolate", ["linear"], ["zoom"], ...ZOOMS.flatMap(([z, k]) => [z, ["+", 0.4, ["*", k / 12, ["get", "size"]]]])],
      "symbol-sort-key": ["-", 0, ["get", "riders"]] },
    paint: { "text-color": id === "vre" ? "#A83A0C" : "#1B2621", "text-halo-color": "#FAFBF6", "text-halo-width": 1.8 } });
  label("vre", 9);
  label("metro", 9.5);
  applyLayers();
  drawKey();
});

function applyLayers() {
  if (!map.getLayer("metro-label")) return;
  const vis = (id, on) => map.setLayoutProperty(id, "visibility", on ? "visible" : "none");
  for (const [kind, ids] of Object.entries(LAYERS)) ids.forEach((id) => vis(id, mode === "ridership" && shown[kind]));
  vis("rail-metro", mode === "routes" || shown.metro);
  vis("rail-vre", mode === "routes" || shown.vre);
  const op = $("operator").value;
  const filter = op ? ["==", ["get", "operator"], op] : null;
  map.setFilter("bus", filter);
  map.setFilter("bus-hit", filter);
}

// ---------------------------------------------------------------- what's under the pointer
const popup = new maplibregl.Popup({ closeButton: false, closeOnClick: false, maxWidth: "300px", offset: 10 });
let pinned = null;          // the clicked popup stays until closed or another click
function highlight(id) { if (map.getLayer("bus-on")) map.setFilter("bus-on", ["==", ["get", "id"], id ?? -1]); }

function card(item) {
  return el("div", { className: "pop" }, el("h3", { textContent: item.name }),
    item.detail ? el("p", { textContent: item.detail }) : null,
    ...item.facts.map(([n, what]) => el("p", {}, el("b", { textContent: n }), ` ${what}`)),
    item.note ? el("p", { textContent: item.note }) : null);
}
function corridor(items) {   // several routes on one street
  const first = items.slice(0, 7);
  return el("div", { className: "pop" }, el("h3", { textContent: `${items.length} bus routes here` }),
    el("p", { textContent: `Average weekday riders, whole route${items.some((i) => i.operator === "MTA") ? " (MTA: estimates)" : ""}` }),
    el("ul", {}, ...first.map((i) => el("li", {}, i.name, el("b", { textContent: num(i.riders) })))),
    items.length > first.length ? el("p", { textContent: `and ${items.length - first.length} more` }) : null);
}
function under(point) {
  const reach = phone.matches ? 8 : 3;
  const box = [[point.x - reach, point.y - reach], [point.x + reach, point.y + reach]];
  for (const kind of ["metro", "vre", "cabi"]) {
    const hits = shown[kind] ? map.queryRenderedFeatures(box, { layers: [kind] }) : [];
    if (hits.length) {      // the nearest center, since circles overlap downtown
      const near = (f) => { const p = map.project(f.geometry.coordinates); return Math.hypot(p.x - point.x, p.y - point.y); };
      const f = hits.reduce((a, b) => (near(b) < near(a) ? b : a));
      const item = KINDS[kind].items[f.properties.id];
      return { at: item.at, node: card(item), bus: null };
    }
  }
  if (!shown.bus) return null;
  const ids = [...new Set(map.queryRenderedFeatures(point, { layers: ["bus-hit"] }).map((f) => f.properties.id))].sort((a, b) => a - b);
  if (!ids.length) return null;
  const items = ids.map((i) => busItems[i]);
  return { at: null, node: items.length > 1 ? corridor(items) : card(items[0]), bus: ids.length === 1 ? ids[0] : null };
}
function unpin() { const p = pinned; pinned = null; p?.remove(); highlight(null); }
function pin(at, node, bus) {
  unpin();
  popup.remove();
  const p = new maplibregl.Popup({ closeOnClick: false, maxWidth: "300px", offset: 10 }).setLngLat(at).setDOMContent(node).addTo(map);
  p.on("close", () => { if (pinned === p) { pinned = null; highlight(null); } });
  pinned = p;
  highlight(bus);
}
map.on("mousemove", (e) => {
  if (mode !== "ridership" || !map.getLayer("metro-label")) return;
  const hit = under(e.point);
  map.getCanvas().style.cursor = hit ? "pointer" : "";
  if (pinned) return;
  if (!hit) { popup.remove(); highlight(null); return; }
  popup.setLngLat(hit.at || e.lngLat).setDOMContent(hit.node).addTo(map);
  highlight(hit.bus);
});
map.getCanvas().addEventListener("mouseleave", () => { popup.remove(); if (!pinned) highlight(null); });
map.on("click", (e) => {
  if (mode !== "ridership" || !map.getLayer("metro-label")) return;
  const hit = under(e.point);
  if (hit) pin(hit.at || e.lngLat, hit.node, hit.bus); else unpin();
});

// ---------------------------------------------------------------- panel
document.querySelectorAll("[data-layer]").forEach((box) => {
  box.checked = shown[box.dataset.layer];
  box.addEventListener("change", () => { shown[box.dataset.layer] = box.checked; popup.remove(); unpin(); applyLayers(); });
});
$("operator").addEventListener("change", () => { show("bus"); popup.remove(); unpin(); applyLayers(); drawTop(); });
function show(kind) {
  shown[kind] = true;
  document.querySelector(`[data-layer="${kind}"]`).checked = true;
  applyLayers();
}

function drawKey() {
  const k = sizeAt(map.getZoom());
  $("key").replaceChildren(...[1000, 5000, 15000].map((v) => {
    const i = el("i");
    i.style.width = i.style.height = `${Math.max(4, 2 * k * radius(v))}px`;
    return el("span", {}, i, num(v));
  }));
}
map.on("zoomend", drawKey);

$("totals").append(...data.regional_totals.map((t) => el("div", {},
  el("dt", { textContent: t.measure.replace("avg weekday entries", "entries, average weekday").replace("avg weekday boardings", "boardings, average weekday").replace("trips in August", "trips, all of August") }),
  el("dd", { textContent: num(t.value) }))));

let allTop = false;
function drawTop() {
  const kind = $("topKind").value, op = $("operator").value;
  const items = KINDS[kind].items.filter((i) => kind !== "bus" || !op || i.operator === op);
  $("topUnit").textContent = KINDS[kind].unit;
  $("top").replaceChildren(...items.slice(0, allTop ? undefined : 8).map((item, n) => {
    const b = el("button", { type: "button" }, el("span", { className: "n", textContent: n + 1 }),
      el("span", {}, item.name, kind === "bus" && item.detail ? el("small", { textContent: item.detail }) : null),
      el("b", { textContent: num(item.riders) }));
    b.addEventListener("click", () => goTo(kind, item));
    return el("li", {}, b);
  }));
  $("more").hidden = items.length <= 8;
  $("more").textContent = allTop ? "Show the top 8" : `Show all ${items.length}`;
}
$("topKind").addEventListener("change", () => { allTop = false; drawTop(); });
$("more").addEventListener("click", () => { allTop = !allTop; drawTop(); });

function goTo(kind, item) {
  if (!map.getLayer("metro-label")) return;
  show(kind);
  const move = { padding: padding(), duration: reduceMotion ? 0 : 900 };
  if (item.path) {
    const b = new maplibregl.LngLatBounds();
    item.path.forEach((p) => b.extend(p));
    map.fitBounds(b, { ...move, maxZoom: 14 });
    pin(item.path[Math.floor(item.path.length / 2)], card(item), item.id);
  } else {
    const { padding: pad, duration } = move;
    // fitBounds, so the padding applies to this move only.
    map.fitBounds([item.at, item.at], { padding: pad, duration, maxZoom: Math.max(map.getZoom(), 13.5) });
    pin(item.at, card(item), null);
  }
}

const changes = data.systems_yoy, low = Math.min(0, ...changes.map((s) => s.yoy_pct)), high = Math.max(...changes.map((s) => s.yoy_pct));
const x = (v) => 100 * (v - low) / (high - low);
$("yoy").style.setProperty("--zero", `${x(0)}%`);
$("yoy").append(...changes.map((s) => {
  const bar = el("i", { className: s.yoy_pct < 0 ? "down" : "" });
  bar.style.left = `${x(Math.min(0, s.yoy_pct))}%`;
  bar.style.width = `${Math.abs(x(s.yoy_pct) - x(0))}%`;
  return el("li", { title: `${num(s.aug_2024)} in August 2024, ${num(s.aug_2025)} in August 2025` },
    el("span", { textContent: s.system }), el("span", { className: "track" }, bar), el("b", { textContent: pct(s.yoy_pct) }));
}));

$("breeze").append(...[...data.vabreeze_aug].sort((a, b) => b.aug_2025 - a.aug_2025).map((r) =>
  el("tr", {}, el("td", { textContent: r.route }), el("td", { textContent: num(r.aug_2025) }), el("td", { textContent: pct(r.vs_jul_2025_pct) }))));

// ---------------------------------------------------------------- tabs
// Which tools get used, for Google Analytics (the tag is in index.html). Never send a drawn route's stops or name.
const track = (name, about) => window.gtag?.("event", name, about);
const mapReady = new Promise((done) => (map.getLayer("metro-label") ? done() : map.on("load", () => done())));
let planner = null;
async function setMode(next) {
  if (next === "routes" && mode !== next) track("analyzer_new_route_open");
  mode = next;
  for (const m of ["ridership", "routes"]) {
    $(`view-${m}`).hidden = m !== next;
    $(`tab-${m}`).setAttribute("aria-selected", String(m === next));
    $(`tab-${m}`).tabIndex = m === next ? 0 : -1;
  }
  $("sub").textContent = next === "routes" ? "Who would ride a new route" : "Where people rode in August 2025";
  $("content").scrollTop = 0;
  popup.remove(); unpin(); applyLayers(); drawKey(); sizeSheet();
  map.getCanvas().style.cursor = next === "routes" ? "crosshair" : "";
  if (next === "routes" && !planner) {
    planner = import("./planner.js").then((m) => mapReady.then(() => m.start({ map, maplibregl, el, num, line, padding, phone, reduceMotion, sizeAt, ZOOMS, track })));
    planner.catch(() => { planner = null; $("status").hidden = false; $("statusText").textContent = "The route model didn't load. Reload the page to try again."; });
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
