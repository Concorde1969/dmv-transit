// Colorado Connector route visualizer: the proposed line, its stations and the transit
// that connects to it, on the self-hosted Protomaps "light" basemap (mint-tinted) that
// DMV Transit uses. Only Colorado is shown; everything outside the state is masked.
import * as ML from "/static/map/vendor/maplibre-gl.mjs";

const maplibregl = ML.default || ML;
// The page lives at "/" locally and at /colorado-connector/ on dmvtransit.com, so its own
// files are addressed relative to the page; the shared map assets stay at /static/map.
const ORIGIN = location.origin;
const here = (path) => new URL(path, location.href).href;
const LINE = "#D9622B";
const OUTSIDE = "#E3E9E2";          // fill over everything beyond the state line
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
const SITE = {
  "fort-collins": "fort-collins-station", loveland: "loveland-station", longmont: "longmont-station",
  boulder: "boulderstation", louisville: "louisville-station", broomfield: "broomfield-station",
  westminster: "westminster-station", denver: "denver-station", littleton: "littleton-station",
  "sterling-ranch": "sterling-ranch-station", "colorado-springs": "colorado-springs",
  pueblo: "pueblo-station", trinidad: "trinidad-station",
};
const isEvent = ["==", ["get", "status"], "event"];
// Zoom-scaled size that differs for event stations (MapLibre needs the zoom curve outermost).
const eventWidth = (ev, reg) => ["interpolate", ["linear"], ["zoom"],
  ...[6, 12, 16].flatMap((z, i) => [z, ["case", isEvent, ev[i], reg[i]]])];
// Basemap layers that cost the most to draw and add nothing to a transit map:
// building footprints, points of interest, house numbers, one-way arrows, and
// labels for places that are never in view.
const SKIP_LAYERS = new Set(["buildings", "pois", "address_label", "roads_oneway",
  "water_label_ocean", "earth_label_islands", "places_country"]);

const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const $ = (id) => document.getElementById(id);

function baseStyle() {
  const protocol = new pmtiles.Protocol();
  maplibregl.addProtocol("pmtiles", protocol.tile);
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
        type: "vector", url: `pmtiles://${here("data/colorado.pmtiles")}`,
        attribution: '<a href="https://protomaps.com">Protomaps</a> &copy; <a href="https://openstreetmap.org/copyright">OpenStreetMap</a>',
      },
    },
    layers: basemaps.layers("protomaps", flavor, { lang: "en" }).filter((l) => !SKIP_LAYERS.has(l.id)),
  };
}

const get = (u) => fetch(u).then((r) => r.json());
const [stations, alignment, colorado, agencies] = await Promise.all([
  get(here("data/stations.geojson")), get(here("data/alignment.geojson")),
  get(here("data/colorado.geojson")), get(here("data/agencies.json")),
]);

// The state's bounding box, and pan limits a little beyond it.
const CO = bbox(colorado.geometry.coordinates[0]);
const MAP_BOUNDS = [[CO[0] - 3.5, CO[1] - 3.5], [CO[2] + 3.5, CO[3] + 3.5]];  // room for tall phone screens

// Phones get the map alone: no panel, so its data credits go in the map's attribution.
const isPhone = () => matchMedia("(max-width: 720px)").matches;
const CREDITS = 'Stations: <a href="https://coloradoconnector.com/stations/">coloradoconnector.com</a> · Transit: GTFS via <a href="https://www.transit.land">Transitland</a>';

const map = new maplibregl.Map({
  container: "map", style: baseStyle(), center: [-105.55, 39.0], zoom: 6.5,
  minZoom: 5, maxZoom: 18, maxBounds: MAP_BOUNDS,
  pixelRatio: Math.min(devicePixelRatio || 1, 2),
  fadeDuration: 0,             // labels appear as soon as tiles do, no 300 ms fade
  attributionControl: isPhone() ? { compact: true, customAttribution: CREDITS } : { compact: true }, dragRotate: false, pitchWithRotate: false,
});
// Open on the whole state; a phone's narrow screen can't show it, so open on the line there.
map.fitBounds(isPhone() ? lineBounds() : [[CO[0], CO[1]], [CO[2], CO[3]]], { padding: pad(), animate: false });
map.touchZoomRotate.disableRotation();
window.cocoMap = map;   // handy in the browser console
map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "bottom-right");
map.addControl(new maplibregl.ScaleControl({ unit: "imperial" }), "bottom-right");

function bbox(ring) {
  const b = [180, 90, -180, -90];
  for (const [x, y] of ring) { b[0] = Math.min(b[0], x); b[1] = Math.min(b[1], y); b[2] = Math.max(b[2], x); b[3] = Math.max(b[3], y); }
  return b;
}
function lineBounds() {
  const b = new maplibregl.LngLatBounds();
  for (const f of alignment.features) for (const c of f.geometry.coordinates) b.extend(c);
  return b;
}
function pad() {
  return isPhone()
    ? { top: 30, bottom: 80, left: 20, right: 20 }
    : { top: 40, bottom: 40, left: 340 + 16 + 30, right: 50 };
}

// ------------------------------------------------------------------ layers
const width = (lo, mid, hi) => ["interpolate", ["linear"], ["zoom"], 6, lo, 12, mid, 16, hi];
const tierIs = (t) => ["==", ["get", "tier"], t];
const NONE = ["==", ["get", "route_id"], "\u0000"];   // matches no feature

map.on("load", () => {
  // Everything outside Colorado: the world with the state cut out, drawn over the basemap
  // (labels included), so only Colorado shows.
  map.addSource("outside", { type: "geojson", data: {
    type: "Feature", properties: {},
    geometry: { type: "Polygon", coordinates: [
      [[-180, -85], [180, -85], [180, 85], [-180, 85], [-180, -85]],
      colorado.geometry.coordinates[0],
    ] },
  } });
  map.addLayer({ id: "outside", type: "fill", source: "outside", paint: { "fill-color": OUTSIDE } });
  map.addLayer({ id: "state-line", type: "line", source: "outside",
    paint: { "line-color": "#7E918A", "line-width": width(1.2, 1.6, 2) } });

  // Connecting transit. maxzoom 14: the browser cuts these into tiles up to z14 and
  // stretches them beyond, which is far less work than cutting to z18.
  map.addSource("routes", { type: "geojson", data: here("data/transit_routes.geojson"), maxzoom: 14, tolerance: 0.5 });
  map.addSource("tstops", { type: "geojson", data: here("data/transit_stops.geojson"), maxzoom: 14 });

  // Local buses under rail under intercity; all under the Colorado Connector. All solid:
  // the only dashed line on the map is the Connector's own future extension. Zoomed out,
  // connecting transit is thin and faded so the Connector reads first; it firms up as
  // you zoom in to where connections matter.
  const fade = (out, inn) => ["interpolate", ["linear"], ["zoom"], 7, out, 12, inn];
  map.addLayer({ id: "routes-local", type: "line", source: "routes", filter: tierIs(3),
    layout: { "line-join": "round", "line-cap": "round" },
    paint: { "line-color": ["get", "color"], "line-width": width(0.5, 1.6, 3.5), "line-opacity": fade(0.3, 0.8) } });
  map.addLayer({ id: "routes-rail", type: "line", source: "routes", filter: tierIs(2),
    layout: { "line-join": "round", "line-cap": "round" },
    paint: { "line-color": ["get", "color"], "line-width": width(0.9, 2.6, 5), "line-opacity": fade(0.55, 0.95) } });
  map.addLayer({ id: "routes-intercity", type: "line", source: "routes", filter: tierIs(1),
    layout: { "line-join": "round", "line-cap": "round" },
    paint: { "line-color": ["get", "color"], "line-width": width(1, 2.2, 4), "line-opacity": fade(0.6, 0.9) } });

  const stopPaint = (r6, r12, r16) => ({
    "circle-radius": width(r6, r12, r16), "circle-color": "#FFFFFF",
    "circle-stroke-color": ["get", "color"], "circle-stroke-width": width(1, 1.6, 2.4),
  });
  map.addLayer({ id: "tstops-local", type: "circle", source: "tstops", minzoom: 13, filter: tierIs(3), paint: stopPaint(1.5, 2.5, 4.5) });
  map.addLayer({ id: "tstops-rail", type: "circle", source: "tstops", minzoom: 10, filter: tierIs(2), paint: stopPaint(2, 3.5, 5.5) });
  map.addLayer({ id: "tstops-intercity", type: "circle", source: "tstops", minzoom: 8, filter: tierIs(1), paint: stopPaint(2.5, 4, 6) });

  // The selected route, drawn bold over all other transit (but under the Connector), as on
  // DMV Transit. Empty until a route is clicked.
  map.addLayer({ id: "route-hi-casing", type: "line", source: "routes", filter: NONE,
    layout: { "line-join": "round", "line-cap": "round" },
    paint: { "line-color": "#FFFFFF", "line-width": width(5, 9, 14) } });
  map.addLayer({ id: "route-hi", type: "line", source: "routes", filter: NONE,
    layout: { "line-join": "round", "line-cap": "round" },
    paint: { "line-color": ["get", "color"], "line-width": width(3, 6, 10) } });

  // The Colorado Connector on top, the heaviest thing on the map: a soft shadow, a white
  // casing, then the line. Its future extension is the same orange, dashed.
  map.addSource("alignment", { type: "geojson", data: alignment });
  map.addSource("stations", { type: "geojson", data: stations });
  map.addLayer({ id: "line-shadow", type: "line", source: "alignment",
    layout: { "line-join": "round", "line-cap": "round" },
    paint: { "line-color": "#1B2621", "line-width": width(10, 17, 24), "line-opacity": 0.12, "line-blur": 3 } });
  map.addLayer({ id: "line-casing", type: "line", source: "alignment",
    layout: { "line-join": "round", "line-cap": "round" },
    paint: { "line-color": "#FFFFFF", "line-width": width(7, 12, 17) } });
  map.addLayer({ id: "line", type: "line", source: "alignment", filter: ["==", ["get", "status"], "proposed"],
    layout: { "line-join": "round", "line-cap": "round" },
    paint: { "line-color": LINE, "line-width": width(4.5, 8, 12) } });
  map.addLayer({ id: "line-future", type: "line", source: "alignment", filter: ["==", ["get", "status"], "future"],
    layout: { "line-join": "round" },
    paint: { "line-color": LINE, "line-width": width(4.5, 8, 12), "line-dasharray": [1.6, 1.1] } });
  // Special-event stations: a smaller solid orange dot, so they read as part of the line
  // but clearly not one of its regular stations.
  map.addLayer({ id: "stops", type: "circle", source: "stations",
    paint: {
      "circle-radius": eventWidth([3.5, 6.5, 9], [5.5, 9, 12]),
      "circle-color": ["case", isEvent, LINE, "#FFFFFF"],
      "circle-stroke-color": ["case", ["==", ["get", "status"], "future"], LINE, isEvent, "#FFFFFF", "#1B2621"],
      "circle-stroke-width": eventWidth([1.8, 2.6, 3.2], [2.8, 3.8, 4.8]),
    } });
  map.addLayer({ id: "stop-labels", type: "symbol", source: "stations",
    layout: {
      "text-field": ["get", "name"], "text-font": ["Noto Sans Medium"],
      "text-size": eventWidth([11.5, 13.5, 15.5], [13, 15, 17]),
      "text-anchor": "left", "text-offset": [1.1, 0], "text-optional": true,
      "symbol-sort-key": ["case", isEvent, 1, 0],   // regular stations win label collisions
    },
    paint: { "text-color": "#1B2621", "text-halo-color": "#FAFBF6", "text-halo-width": 2.2 } });

  applyAgencyFilter();
  map.on("click", onMapClick);
  map.on("mousemove", (e) => {
    map.getCanvas().style.cursor = map.queryRenderedFeatures(hitBox(e.point), { layers: CLICKABLE }).length ? "pointer" : "";
  });
});

// ------------------------------------------------------------------ clicks + popups
const CLICKABLE = ["stops", "tstops-intercity", "tstops-rail", "tstops-local", "routes-intercity", "routes-rail", "routes-local"];
const hitBox = (p) => [[p.x - 5, p.y - 5], [p.x + 5, p.y + 5]];
let popup;

function showPopup(lngLat, html, onClose) {
  popup?.remove();
  popup = new maplibregl.Popup({ offset: 12, maxWidth: "300px" }).setLngLat(lngLat).setHTML(html).addTo(map);
  if (onClose) popup.on("close", onClose);
  return popup.getElement();
}

// ------------------------------------------------------------------ route highlight
// While a route is selected the other transit lines fade back, so the whole selected
// route reads clearly end to end.
const ROUTE_LAYERS = ["routes-local", "routes-rail", "routes-intercity"];
let restoreOpacity = null;
function highlightRoute(feed, routeId) {
  const match = routeId == null ? NONE : ["all", ["==", ["get", "feed"], feed], ["==", ["get", "route_id"], routeId]];
  map.setFilter("route-hi", match);
  map.setFilter("route-hi-casing", match);
  if (routeId != null && !restoreOpacity) {
    restoreOpacity = Object.fromEntries(ROUTE_LAYERS.map((id) => [id, map.getPaintProperty(id, "line-opacity")]));
    for (const id of ROUTE_LAYERS) map.setPaintProperty(id, "line-opacity", 0.18);
  } else if (routeId == null && restoreOpacity) {
    for (const id of ROUTE_LAYERS) map.setPaintProperty(id, "line-opacity", restoreOpacity[id] ?? 1);
    restoreOpacity = null;
  }
}

addEventListener("keydown", (e) => { if (e.key === "Escape") popup?.remove(); });

function onMapClick(e) {
  const hits = map.queryRenderedFeatures(hitBox(e.point), { layers: CLICKABLE });
  if (!hits.length) return;
  const f = hits.sort((a, b) => CLICKABLE.indexOf(a.layer.id) - CLICKABLE.indexOf(b.layer.id))[0];
  const p = f.properties;
  if (f.layer.id === "stops") return openStation(p.id);
  if (f.layer.id.startsWith("tstops")) {
    return showPopup(f.geometry.coordinates, `<div class="pop">
      <h2>${esc(p.name)}</h2>
      <p class="agency"><span class="swatch" style="background:${esc(p.color)}"></span>${esc(p.agency)}</p>
      <p>${esc(p.routes)}</p></div>`);
  }
  // A route: list every route under the click (lines often share a street), highlight the
  // first, and let a click on another name in the list highlight that one instead.
  const seen = new Set(), routes = [];
  for (const h of hits.filter((h) => h.layer.id.startsWith("routes"))) {
    const q = h.properties, key = q.feed + q.route_id;
    if (seen.has(key)) continue;
    seen.add(key);
    routes.push(q);
  }
  const shown = routes.slice(0, 8);
  const rows = shown.map((q, i) => `<li><button type="button" data-i="${i}" aria-pressed="${i === 0}">
      <span class="swatch" style="background:${esc(q.color)}"></span><b>${esc(q.short || q.long)}</b>
      ${q.short && q.long ? `<small>${esc(q.long)}</small>` : ""}<small>${esc(q.agency)}</small></button></li>`);
  const el = showPopup(e.lngLat, `<div class="pop">
    ${shown.length > 1 ? `<p class="hint">${shown.length} routes here. Pick one to show it.</p>` : ""}
    <ul class="routes">${rows.join("")}</ul>
    ${routes.length > 8 ? `<p>and ${routes.length - 8} more</p>` : ""}</div>`, () => highlightRoute(null));
  highlightRoute(shown[0].feed, shown[0].route_id);
  el.querySelector(".routes").addEventListener("click", (ev) => {
    const b = ev.target.closest("button[data-i]");
    if (!b) return;
    const q = shown[+b.dataset.i];
    highlightRoute(q.feed, q.route_id);
    for (const x of el.querySelectorAll(".routes button")) x.setAttribute("aria-pressed", String(x === b));
  });
}

// ------------------------------------------------------------------ station list
const STATUS_NOTE = { future: " · future stop", event: " · special event station" };
const byId = Object.fromEntries(stations.features.map((f) => [f.properties.id, f]));
const list = $("stations");
const feats = stations.features;
list.innerHTML = feats.map((f, i) => {
  const p = f.properties;
  const nextFuture = feats[i + 1]?.properties.status === "future" && p.status !== "future";
  const cls = [p.status === "future" || p.status === "event" ? p.status : "", nextFuture ? "before-future" : ""].join(" ").trim();
  return `<li class="${cls}"><button type="button" data-id="${esc(p.id)}">
    <span class="dot" aria-hidden="true"><i></i></span>
    <span class="name">${esc(p.name)}<small>${esc(p.city)}${STATUS_NOTE[p.status] ?? ""}</small></span>
    <span class="mi" title="Track miles from the north end of the line">${p.mile.toFixed(1)} mi</span>
  </button></li>`;
}).join("");
list.addEventListener("click", (e) => {
  const b = e.target.closest("button[data-id]");
  if (b) openStation(b.dataset.id, true);
});

const TAG = { proposed: "Proposed station", future: "Future stop", event: "Special event station" };
function openStation(id, fly = false) {
  const f = byId[id];
  if (!f) return;
  const p = f.properties, [lon, lat] = f.geometry.coordinates;
  for (const b of list.querySelectorAll("button")) b.setAttribute("aria-current", String(b.dataset.id === id));
  if (fly) map.flyTo({ center: [lon, lat], zoom: 14, padding: pad(), duration: reduceMotion ? 0 : 1100 });
  showPopup([lon, lat], `<div class="pop">
      <h2>${esc(p.name)}</h2>
      <span class="tag ${esc(p.status)}">${TAG[p.status] ?? TAG.proposed}</span>
      <p>${esc(p.location)}</p>
      ${p.status === "event" ? `<p>Served on game and event days. Still being worked out with the host railroads and partners.</p>` : ""}
      <p class="ll">${lat.toFixed(6)}, ${lon.toFixed(6)} · mile ${p.mile.toFixed(1)}</p>
      <a href="https://coloradoconnector.com/stations/${SITE[id] ? SITE[id] + "/" : ""}" target="_blank" rel="noopener">${SITE[id] ? "Station page" : "Stations page"}</a>
    </div>`);
}

// ------------------------------------------------------------------ agency toggles
const shown = new Set(agencies.map((a) => a.name));
const groups = [["Intercity", (a) => a.tier === 1], ["Regional and local", (a) => a.tier !== 1]];
$("agencies").innerHTML = groups.map(([title, test]) => `<li class="group">${title}</li>` +
  agencies.filter(test).map((a) => `<li><label>
    <input type="checkbox" checked value="${esc(a.name)}" />
    <span class="swatch" style="background:${esc(a.color)}"></span>
    <span class="aname">${esc(a.name)}</span>
    <small>${a.routes} ${a.routes === 1 ? "route" : "routes"}</small>
  </label></li>`).join("")).join("");
$("agencyCount").textContent = `${agencies.length} agencies`;
$("agencies").addEventListener("change", (e) => {
  if (e.target.type !== "checkbox") return;
  e.target.checked ? shown.add(e.target.value) : shown.delete(e.target.value);
  applyAgencyFilter();
});
$("allAgencies").addEventListener("click", () => {
  const all = shown.size !== agencies.length;
  for (const box of $("agencies").querySelectorAll("input")) { box.checked = all; all ? shown.add(box.value) : shown.delete(box.value); }
  applyAgencyFilter();
});

function applyAgencyFilter() {
  if (!map.getLayer("routes-local")) return;
  const on = ["in", ["get", "agency"], ["literal", [...shown]]];
  for (const [id, t] of [["routes-local", 3], ["routes-rail", 2], ["routes-intercity", 1],
    ["tstops-local", 3], ["tstops-rail", 2], ["tstops-intercity", 1]]) {
    map.setFilter(id, ["all", tierIs(t), on]);
  }
  $("allAgencies").textContent = shown.size === agencies.length ? "Hide all" : "Show all";
}
