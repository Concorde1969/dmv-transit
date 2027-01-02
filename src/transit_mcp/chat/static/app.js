// DMV Transit - map-first, leave-now trip planner.
// Data: /api/geocode, /api/trip, /api/trip/live (chat/trip_api.py). Map: MapLibre GL with a
// self-hosted Protomaps basemap (/tiles/dmv.pmtiles); all files are served by this site.
// Each search becomes a trip card in the panel's thread, next to the assistant's answers.
import * as ML from "/static/map/vendor/maplibre-gl.mjs";
import { KIND, savedPoint, sortPlaces } from "/static/places.js";
import { placePopup } from "/static/popups.js";
import { ago, reportItem } from "/static/reports.js";
import { announce, append, pin } from "/static/thread.js";
import { track } from "/static/track.js";
import { buzzFor } from "/static/tripbuzz.js";
import { createTracker } from "/static/tripfollow.js";

const maplibregl = ML.default || ML;
const $ = (id) => document.getElementById(id);
const ORIGIN = location.origin;
const DMV_CENTER = [-77.0369, 38.9072];
// How far the map (flat and 3D) goes: Martinsburg (west, and the farthest north) to
// Annapolis (east), Fredericksburg's VRE station (south), past North Baltimore — with
// about 5 km to spare on each side.
const MAP_BOUNDS = [[-78.02, 38.25], [-76.42, 39.51]];
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
const isPhone = () => matchMedia("(max-width: 720px)").matches;

const state = {
  from: null,            // {lat, lon, label, source, kind} or null = "My location"
  to: null,
  me: null,              // last known position
  plan: null,
  selected: null,        // index into plan.options
  view: "list",          // list | detail
  searchId: null,        // the server's ID for the last search (usage log)
  saved: [],             // the signed-in visitor's saved places (account.js)
  accounts: false,       // whether accounts are available on this site
  modes: loadModes(),    // other ways to travel the rider turned on: bike, bikeshare, drive
};
let map, youMarker, destMarker, liveTimer, savedMarkers = [], savedPopup;
// Following a trip on the map, step by step (see "follow on the map" below).
const journey = { on: false, opt: null, i: 0, steps: [], feats: [], watch: null, me: null,
  tracker: null, seen: null, hold: null, free: false, lastFix: null, timer: null, wake: null,
  said: "", answered: new Map(), cancelled: new Set() };
let stepPins = [];

// ------------------------------------------------------------------ helpers
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const clock = (epoch) => new Date(epoch * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const mins = (s) => Math.max(0, Math.round(s / 60));
const nowS = () => Date.now() / 1000;
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const isRail = (leg) => ["subway", "rail", "tram", "monorail"].includes(leg.route_type);

function routeLabel(leg) {
  const short = (leg.route_short_name || "").trim();
  const long = (leg.route_long_name || "").trim();
  if (isRail(leg)) {
    if (long && short.length <= 2) return /line$/i.test(long) ? long : `${long} Line`;
    return short || long || leg.route_id;
  }
  return short || long || leg.route_id;
}

const ICONS = {
  bus: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="3" width="16" height="14" rx="3"/><path d="M4 11h16M8 21v-4M16 21v-4"/></svg>',
  rail: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="3" width="14" height="14" rx="4"/><path d="M5 11h14M8 21l2-4M16 21l-2-4"/></svg>',
  alert: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0zM12 9v4M12 17h.01"/></svg>',
  walk: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="13" cy="4" r="2"/><path d="M10 22l2-7-3-3 1-5 4 3 3 1M9 12l-3 3"/></svg>',
  chev: '<svg class="chev" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>',
  back: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg>',
  flag: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 21V4M5 4h11l-2 4 2 4H5"/></svg>',
  bike: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="5.5" cy="17" r="3.5"/><circle cx="18.5" cy="17" r="3.5"/><path d="M5.5 17l4-8h6l3 8M9.5 9L8 6H6M15.5 9l-3 8"/></svg>',
  dock: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="5.5" cy="16" r="3.5"/><circle cx="18.5" cy="16" r="3.5"/><path d="M5.5 16l4-7h6l3 7M9.5 9L8 6M15.5 9l-3 7M2 22h20"/></svg>',
  car: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 17H3v-5l2-5h14l2 5v5h-2M5 12h14"/><circle cx="7.5" cy="17" r="2"/><circle cx="16.5" cy="17" r="2"/></svg>',
  route: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="6" cy="19" r="2.5"/><circle cx="18" cy="5" r="2.5"/><path d="M8.5 19H15a3.5 3.5 0 0 0 0-7H9a3.5 3.5 0 0 1 0-7h6.5"/></svg>',
};

// Readable text on any route color: feeds' own text colors are sometimes unreadable
// (e.g. black on navy), so pick white or near-black by contrast.
function luminance(hex) {
  const n = parseInt(hex.slice(1), 16);
  const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
    v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
}
function textOn(bg) {
  if (!/^#[0-9a-f]{6}$/i.test(bg || "")) return "#ffffff";
  const L = luminance(bg);
  return (1.05 / (L + 0.05)) >= ((L + 0.05) / (luminance("#1B2621") + 0.05)) ? "#ffffff" : "#1B2621";
}

// A Metro ride that any of several lines makes (Blue, Orange or Silver through
// downtown): its own train first, then the other lines' next trains (leg.also).
function lineChoices(leg) {
  const seen = new Set(), out = [];
  for (const l of [leg, ...(leg.also || []).map((a) => ({ ...a, route_type: leg.route_type }))]) {
    const key = l.route_id || l.route_short_name;
    if (!seen.has(key)) { seen.add(key); out.push(l); }
  }
  return out;
}
function linesLabel(leg) {
  const ls = lineChoices(leg);
  if (ls.length === 1) return routeLabel(leg);
  const names = ls.map((l) => routeLabel(l).replace(/ Line$/i, ""));
  const all = ls.every((l) => / Line$/i.test(routeLabel(l)));
  return `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}${all ? " Line" : ""}`;
}
// The pills for a ride: one per line it can take (Metro bullets side by side).
function ridePills(leg) {
  const ls = lineChoices(leg);
  if (ls.length === 1) return pill(leg);
  return `<span class="pill-group" aria-label="${esc(linesLabel(leg))}">${ls.map((l) => {
    const short = (l.route_short_name || "").trim() || routeLabel(l).slice(0, 2);
    return `<span class="pill rail bullet-only" style="background:${esc(l.color)};color:${textOn(l.color)}" title="${esc(routeLabel(l))}"><span class="bullet">${esc(short)}</span></span>`;
  }).join("")}</span>`;
}

function pill(leg) {
  const style = `background:${esc(leg.color)};color:${textOn(leg.color)}`;
  if (isRail(leg)) {
    // Metro-style line letters ("R", "OR") get a bullet; other trains a train icon.
    const short = (leg.route_short_name || "").trim();
    const mark = short && short.length <= 2 ? `<span class="bullet">${esc(short)}</span>` : ICONS.rail;
    return `<span class="pill rail" style="${style}">${mark}${esc(routeLabel(leg))}</span>`;
  }
  return `<span class="pill" style="${style}">${ICONS.bus}${esc(routeLabel(leg))}</span>`;
}

const rides = (opt) => opt.legs.filter((l) => l.mode === "ride");
// A trip with no timetable (walking or biking the whole way): leave whenever.
const anytime = (opt) => Boolean(opt?.walk_only || opt?.door_to_door);

// ------------------------------------------------------------------ other ways to travel
// Bike, Capital Bikeshare and driving to a park & ride lot: off unless the rider turns
// them on (remembered on this device). Asked for after the transit options are shown.
const MODES = {
  bike: { label: "My bike", icon: "bike", color: "#3B7D23", verb: "Bike", how: "by bike" },
  bikeshare: { label: "Capital Bikeshare", icon: "dock", color: "#DE6A3A", verb: "Bikeshare", how: "by Capital Bikeshare" },
  drive: { label: "Drive to park & ride", icon: "car", color: "#55606B", verb: "Drive", how: "driving" },
};
const LEG_MODE = { bike: "bike", bikeshare: "bikeshare", drive: "drive" };
function loadModes() {
  try { return new Set(JSON.parse(localStorage.getItem("dmv.modes") || "[]").filter((m) => m in { bike: 1, bikeshare: 1, drive: 1 })); }
  catch (_) { return new Set(); }
}
function saveModes() {
  try { localStorage.setItem("dmv.modes", JSON.stringify([...state.modes])); } catch (_) { /* private mode */ }
}
function renderModes() {
  const row = $("modeRow");
  if (!row) return;
  row.querySelectorAll(".mode-chip").forEach((b) => b.setAttribute("aria-pressed", String(state.modes.has(b.dataset.mode))));
}
$("modeRow")?.querySelectorAll(".mode-chip").forEach((b) => {
  b.querySelector(".mode-icon").innerHTML = ICONS[MODES[b.dataset.mode].icon];
  b.addEventListener("click", () => {
    const m = b.dataset.mode, on = !state.modes.has(m);
    if (on) state.modes.add(m); else state.modes.delete(m);
    saveModes(); renderModes();
    track("modes_changed", { search_id: state.searchId, detail: { mode: m, on } });
    const plan = state.plan;
    if (!plan || !block) return;
    if (on) fetchModes(plan, block, [m]);
    else { delete plan.extra?.[m]; mergePlan(plan); afterMerge(plan); }
  });
});
renderModes();

// The best of each way to travel near the top: transit, then bike, bikeshare, drive (the
// same order as the server's merge_options).
const GROUP = { bike: "bike", bike_park: "bike", bike_board: "bike", bikeshare: "bikeshare",
  bikeshare_transit: "bikeshare", drive_transit: "drive" };
function mergePlan(plan) {
  const groups = { transit: [...(plan.transit || [])], bike: [], bikeshare: [], drive: [] };
  for (const [m, opts] of Object.entries(plan.extra || {})) {
    if (!state.modes.has(m)) continue;
    for (const o of opts) groups[GROUP[o.mode] || "bike"].push(o);
  }
  for (const k of ["bike", "bikeshare", "drive"]) groups[k].sort((a, b) => a.arrive_at - b.arrive_at);
  const was = plan.options?.[state.selected];
  const out = [];
  for (let i = 0; Object.values(groups).some((g) => i < g.length); i++) {
    for (const k of ["transit", "bike", "bikeshare", "drive"]) if (i < groups[k].length) out.push(groups[k][i]);
  }
  plan.options = out;
  if (state.plan === plan) {
    const keep = was ? out.indexOf(was) : -1;
    const want = plan.wantId ? out.findIndex((o) => o.id === plan.wantId) : -1;
    state.selected = want >= 0 ? want : keep >= 0 ? keep : out.length ? 0 : null;
    if (want >= 0) plan.wantId = null;
  }
}
function afterMerge(plan) {
  if (state.plan !== plan) return;
  if (block) block.plan = plan;
  if (state.view === "detail" && !plan.options[state.selected]) state.view = "list";
  render(); drawPlan(false);
  loadWalks(plan.options[state.selected]);
}

// Ask for each mode on its own, so each shows as soon as it's ready.
function fetchModes(plan, card, modes = [...state.modes], refresh = false) {
  const from = card.ends.from || plan.origin, to = card.ends.to;
  if (!from || !to || !modes.length) return;
  plan.extra = plan.extra || {};
  plan.pending = new Set([...(plan.pending || []), ...modes]);
  const against = (plan.transit || []).map((o) => ({ arrive_at: Math.round(o.arrive_at), walk_s: Math.round(o.walk_s || 0) }));
  if (state.plan === plan && !refresh) render();
  for (const m of modes) {
    fetch("/api/trip/modes", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ from: { lat: from.lat, lon: from.lon, label: from.label || "" }, to, modes: [m], against, search_id: state.searchId }) })
      .then((r) => (r.ok ? r.json() : null)).catch(() => null)
      .then((data) => {
        plan.pending.delete(m);
        if (data?.bikeshare) plan.bikeshare = data.bikeshare;
        plan.extra[m] = data?.options || [];
        if (!data) plan.modesFailed = true;
        mergePlan(plan);
        afterMerge(plan);
      });
  }
}

// ------------------------------------------------------------------ map
async function initMap() {
  let tiles = false;
  try { tiles = (await fetch("/tiles/dmv.pmtiles", { method: "HEAD" })).ok; } catch (_) {}
  const glyphs = `${ORIGIN}/static/map/fonts/{fontstack}/{range}.pbf`;
  let style = {
    version: 8, glyphs, sources: {},
    layers: [{ id: "bg", type: "background", paint: { "background-color": "#E7EEE6" } }],
  };
  if (tiles && window.pmtiles && window.basemaps) {
    const protocol = new pmtiles.Protocol();
    maplibregl.addProtocol("pmtiles", protocol.tile);
    // Protomaps "light", tinted toward the D.C. Transit mint and turquoise.
    const flavor = {
      ...basemaps.namedFlavor("light"),
      background: "#E7EEE6", earth: "#EEF2EB", water: "#B4D9D3",
      park_a: "#D4E6D2", park_b: "#C9DFC6", wood_a: "#D4E6D2", wood_b: "#C9DFC6",
      buildings: "#DDE3DA", pedestrian: "#E8EDE5",
    };
    style = {
      version: 8, glyphs, sprite: `${ORIGIN}/static/map/sprites/light`,
      sources: {
        protomaps: {
          type: "vector", url: `pmtiles://${ORIGIN}/tiles/dmv.pmtiles`,
          attribution: '<a href="https://protomaps.com">Protomaps</a> &copy; <a href="https://openstreetmap.org/copyright">OpenStreetMap</a>',
        },
      },
      layers: basemaps.layers("protomaps", flavor, { lang: "en" }),
    };
  }
  map = new maplibregl.Map({
    container: "map", style, center: DMV_CENTER, zoom: 10.6, minZoom: 7, maxZoom: 18,
    maxBounds: MAP_BOUNDS,
    attributionControl: { compact: true }, dragRotate: false, pitchWithRotate: false,
  });
  map.touchZoomRotate.disableRotation();
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "bottom-right");
  map.on("load", addTripLayers);
  // Live trip mode: the rider moving the map stops it following them (Follow me returns).
  map.on("dragstart", () => {
    if (!journey.on) return;
    journey.free = true;
    $("followMe").hidden = !journey.lastFix;
  });
  window.dmvMap = map;    // explore.js draws the whole network on it
  applyPadding();
  addEventListener("resize", applyPadding);
}

// What covers the map: the step card while following a trip, the bar when the panel is
// minimized, otherwise the panel.
function cover() {
  if (!$("journey").hidden) return $("journey");
  return $("panel").classList.contains("min") ? $("peek") : $("panel");
}

let lastPadding = "";
function applyPadding() {
  if (!map) return;
  const el = cover(), box = el.getBoundingClientRect();
  const pad = isPhone()
    // Below the bar across the top (with room for a pin), which sits under the status bar.
    ? { top: Math.round(document.querySelector(".topbar").getBoundingClientRect().bottom) + 44,
        bottom: Math.round(innerHeight - box.top) + 20, left: 24, right: 64 }   // the zoom buttons
    : el.id === "peek"
      ? { top: 80, bottom: Math.round(innerHeight - box.top) + 30, left: 40, right: 80 }
      : { top: 80, bottom: 40, left: Math.round(box.right) + 40, right: 80 };
  // Mid-slide the panel can still be below the screen (it's measured again when the
  // slide ends); MapLibre throws on a negative padding.
  for (const k in pad) pad[k] = Math.max(0, pad[k]);
  // Setting the padding stops a camera move in progress, so only when it changes.
  const key = JSON.stringify(pad);
  if (key === lastPadding) return;
  lastPadding = key;
  map.setPadding(pad);
}

// ------------------------------------------------------------------ phone sheet
// On phones the panel is a sheet over the map: normal (the map shows above it) or tall
// (for reading answers). Questions make it tall; a new trip brings the map back.
const panel = $("panel"), sheetToggle = $("sheetToggle");
function setTall(tall) {
  if (!tall) document.body.classList.remove("fullscreen");
  panel.classList.toggle("tall", tall);
  document.body.classList.toggle("sheet-tall", tall);
  sheetToggle.setAttribute("aria-expanded", String(tall));
  sheetToggle.setAttribute("aria-label", tall ? "Show more of the map" : "Make the panel taller");
}
// Drag the sheet by its handle (phones): up for more panel, down for more map. Let go and
// it settles at the nearest stop: the bar at the bottom, the usual height, or tall (a
// flick carries on in its direction). A tap on the handle still toggles tall.
let drag = null, dragged = false;
const TOP_BAR = 62;   // the bar across the top on phones ends here (app.css): the sheet stops under it
sheetToggle.addEventListener("click", () => {
  if (dragged) { dragged = false; return; }
  setTall(!panel.classList.contains("tall"));
});
sheetToggle.addEventListener("pointerdown", (e) => {
  if (!isPhone()) return;
  drag = { y: e.clientY, t: performance.now(), h: panel.getBoundingClientRect().height, moved: false };
  try { sheetToggle.setPointerCapture(e.pointerId); } catch (_) { /* keep going without it */ }
});
sheetToggle.addEventListener("pointermove", (e) => {
  if (!drag) return;
  const dy = e.clientY - drag.y;
  if (!drag.moved && Math.abs(dy) < 6) return;
  drag.moved = true;
  panel.classList.add("dragging");
  panel.style.height = `${Math.max(56, Math.min(innerHeight - TOP_BAR, drag.h - dy))}px`;
});
function endDrag(e) {
  if (!drag) return;
  const d = drag; drag = null;
  if (!d.moved) return;                   // a tap: the click toggles tall
  dragged = true;
  setTimeout(() => { dragged = false; }, 400);
  const h = panel.getBoundingClientRect().height;
  const speed = (e.clientY - d.y) / Math.max(1, performance.now() - d.t);   // px/ms, + is down
  const aim = h - speed * 220;            // where a flick is heading
  panel.classList.remove("dragging");
  panel.style.height = "";
  const exploring = document.body.classList.contains("exploring");
  const stops = [["min", 0], ["normal", innerHeight * (exploring ? 0.36 : 0.58)], ["tall", innerHeight - TOP_BAR]];   // app.css, phones
  const [name] = stops.reduce((best, s) => (Math.abs(s[1] - aim) < Math.abs(best[1] - aim) ? s : best));
  if (name !== "tall") document.activeElement?.blur?.();   // the keyboard goes too
  if (name === "min") { setTall(false); setMin(true, { focus: false }); return; }
  setMin(false, { focus: false });
  setTall(name === "tall");
}
sheetToggle.addEventListener("pointerup", endDrag);
sheetToggle.addEventListener("pointercancel", endDrag);
function sizeSheet() {
  // The map's corner controls (and its attribution) sit just above whatever covers it.
  document.documentElement.style.setProperty("--sheet", isPhone() ? `${Math.round(innerHeight - cover().getBoundingClientRect().top)}px` : "0px");
  applyPadding();
}

// Minimize: the panel folds down to one bar (#peek) so the map has the screen. The bar
// says what's on the map (the trip, or "Where to?") and brings the panel back.
const peek = $("peek"), panelMin = $("panelMin");
function setMin(min, { focus = true } = {}) {
  if (panel.classList.contains("min") !== min) track(min ? "panel_minimized" : "panel_restored");
  if (min) document.body.classList.remove("fullscreen");
  panel.classList.toggle("min", min);
  document.body.classList.toggle("minimized", min);
  peek.hidden = !min || journey.on;
  panelMin.setAttribute("aria-expanded", String(!min));
  updatePeek();
  sizeSheet();
  if (focus) (min ? peek : panelMin).focus({ preventScroll: true });
}
panelMin.addEventListener("click", () => setMin(true));
function openFromPeek(tall = false) {
  const trip = state.plan?.options?.[state.selected];
  setMin(false, { focus: !trip });
  if (tall) setTall(true);
  if (!trip) toInput.focus();            // "Where to?": straight to the search
}
// A tap (or Enter or Space) opens the panel; dragging the bar up does too (a long drag,
// tall).
let peekFrom = null, peekSwiped = false;
peek.addEventListener("pointerdown", (e) => { peekFrom = e.clientY; });
peek.addEventListener("pointerup", (e) => {
  const up = peekFrom == null ? 0 : peekFrom - e.clientY;
  peekFrom = null;
  if (up > 24) { peekSwiped = true; setTimeout(() => { peekSwiped = false; }, 400); openFromPeek(up > 200); }
});
peek.addEventListener("click", (e) => {
  if (peekSwiped) return;
  openFromPeek();
});

function updatePeek() {
  const opt = state.plan?.options?.[state.selected];
  if (opt && state.to) {
    $("peekTitle").textContent = `Leave by ${clock(opt.leave_at)}, arrive ${clock(opt.arrive_at)}`;
    $("peekSub").textContent = opt.walk_only ? `Walk to ${state.to.label}`
      : opt.door_to_door ? `${MODES[opt.mode]?.verb || "Bike"} to ${state.to.label}`
      : `${rides(opt).map(linesLabel).join(", then ")} to ${state.to.label}`;
  } else {
    $("peekTitle").textContent = "Where to?";
    $("peekSub").textContent = "Plan a trip or ask a question";
  }
}

for (const el of [panel, peek, $("journey")]) new ResizeObserver(sizeSheet).observe(el);
// The sheet and the bar slide (app.css): place the map's buttons again once they've landed.
panel.addEventListener("transitionend", (e) => { if (e.target === panel) sizeSheet(); });
peek.addEventListener("animationend", sizeSheet);
window.dmvPanel = {
  // An answer to read: the panel comes back, tall on a phone.
  expand: () => { setMin(false, { focus: false }); if (isPhone()) setTall(true); },
  // More map (Explore, a new trip): a minimized panel stays minimized.
  lower: () => isPhone() && setTall(false),
  show: () => setMin(false, { focus: false }),
  // Explore on a phone: the panel folds to its bar so the map is clear.
  minimize: () => isPhone() && setMin(true, { focus: false }),
  // Typing to the assistant (chat.js): the whole screen on a phone, until focus leaves.
  fullscreen: (on) => setFullscreen(on),
};

function addTripLayers() {
  const empty = { type: "FeatureCollection", features: [] };
  for (const id of ["others", "trip", "stops"]) map.addSource(id, { type: "geojson", data: empty });
  map.addLayer({ id: "others-line", type: "line", source: "others",
    layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": ["get", "color"], "line-width": 5, "line-opacity": 0.28 } });
  map.addLayer({ id: "trip-casing", type: "line", source: "trip", filter: ["==", ["get", "kind"], "ride"],
    layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": "#ffffff", "line-width": 12 } });
  map.addLayer({ id: "trip-ride", type: "line", source: "trip", filter: ["==", ["get", "kind"], "ride"],
    layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": ["get", "color"], "line-width": 7 } });
  map.addLayer({ id: "trip-walk", type: "line", source: "trip", filter: ["==", ["get", "kind"], "walk"],
    layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": "#4A5651", "line-width": 4, "line-dasharray": [0.1, 1.8] } });
  for (const m of ["bike", "bikeshare", "drive"]) {
    map.addLayer({ id: `trip-${m}-casing`, type: "line", source: "trip", filter: ["==", ["get", "kind"], m],
      layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": "#ffffff", "line-width": 9 } });
    map.addLayer({ id: `trip-${m}`, type: "line", source: "trip", filter: ["==", ["get", "kind"], m],
      layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": MODES[m].color, "line-width": 5, ...(m === "bikeshare" ? { "line-dasharray": [2, 1] } : {}) } });
  }
  map.addLayer({ id: "trip-shuttle-casing", type: "line", source: "trip", filter: ["==", ["get", "kind"], "shuttle"],
    layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": "#ffffff", "line-width": 11 } });
  map.addLayer({ id: "trip-shuttle", type: "line", source: "trip", filter: ["==", ["get", "kind"], "shuttle"],
    layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": SHUTTLE_COLOR, "line-width": 6, "line-dasharray": [2, 1.2] } });
  map.addLayer({ id: "trip-shuttle-label", type: "symbol", source: "trip", filter: ["==", ["get", "kind"], "shuttle"],
    layout: { "symbol-placement": "line-center", "text-field": ["get", "name"], "text-font": ["Noto Sans Medium"],
              "text-size": 14, "text-offset": [0, -1.1] },
    paint: { "text-color": "#1B2621", "text-halo-color": "#ffffff", "text-halo-width": 2 } });
  map.addLayer({ id: "stops-dot", type: "circle", source: "stops",
    paint: { "circle-radius": 7, "circle-color": "#ffffff", "circle-stroke-width": 4,
             "circle-stroke-color": ["get", "color"] } });
  map.addLayer({ id: "stops-label", type: "symbol", source: "stops",
    layout: { "text-field": ["get", "name"], "text-font": ["Noto Sans Medium"], "text-size": 14,
              "text-offset": [0, 1.3], "text-anchor": "top", "text-max-width": 12 },
    paint: { "text-color": "#1B2621", "text-halo-color": "#ffffff", "text-halo-width": 2 } });
  if (state.plan) drawPlan();
  drawSaved();
}

const SHUTTLE_COLOR = "#0F7368";
const metres = (a, b) => Math.hypot((a[0] - b[0]) * 111320 * Math.cos(a[1] * Math.PI / 180), (a[1] - b[1]) * 111320);

// The walk drawn inside an airport (airport_paths.json) for the rider's airline: of that
// airline's walks, the one whose terminal end is nearest where the rider is going (or
// coming from). Without arguments: whether the leg has any.
function airportWalk(leg, target, from) {
  const exits = leg.airport?.exits;
  if (!exits?.length) return null;
  const saved = savedAirline();
  const ex = exits.find((e) => e.who === saved) || exits.find((e) => e.default) || exits[0];
  if (!ex.paths?.length) return null;          // not drawn for this airline yet: a straight line
  if (!target) return true;
  const toStation = Boolean(leg.to);           // terminal -> station: the walk starts in the terminal
  const end = toStation ? from : target;
  const tip = (p) => (toStation ? p.coords[0] : p.coords[p.coords.length - 1]);
  return ex.paths.reduce((a, b) => (metres(tip(a), end) <= metres(tip(b), end) ? a : b)).coords;
}
const lineOf = (coords, props) => ({ type: "Feature", properties: props, geometry: { type: "LineString", coordinates: coords } });
const pt = (p) => [p.lon, p.lat];

function optionFeatures(opt) {
  const feats = [], stops = [];
  const o = state.plan.origin, d = state.plan.destination;
  let prev = pt(o);
  for (const [step, leg] of opt.legs.entries()) {
    const line = (coords, props) => lineOf(coords, { ...props, step });
    if (leg.mode === "walk" && leg.airport?.mode === "shuttle") {
      // The airport shuttle between the terminal and the rail station, then any walk.
      const a = leg.airport, terminal = [a.terminal[1], a.terminal[0]];
      const name = `Free ${a.code} shuttle`;
      stops.push({ type: "Feature", properties: { name: `${a.name} terminal`, color: SHUTTLE_COLOR }, geometry: { type: "Point", coordinates: terminal } });
      if (leg.to) {   // terminal -> station
        feats.push(line([prev, terminal], { kind: "walk" }));
        feats.push(line([terminal, pt(leg.to)], { kind: "shuttle", name }));
        prev = pt(leg.to);
      } else {        // station -> terminal
        feats.push(line([leg.from ? pt(leg.from) : prev, terminal], { kind: "shuttle", name }));
        feats.push(line([terminal, pt(d)], { kind: "walk" }));
        prev = pt(d);
      }
    } else if (leg.mode === "walk" && airportWalk(leg)) {
      // Inside the airport: the walk drawn for the rider's airline, not a straight line.
      const target = leg.to ? pt(leg.to) : pt(d);
      const from = leg.from ? pt(leg.from) : prev;
      const path = airportWalk(leg, target, from);
      const near = (a, b) => metres(a, b) < 40;
      feats.push(line([...(near(from, path[0]) ? [] : [from]), ...path, ...(near(path[path.length - 1], target) ? [] : [target])], { kind: "walk" }));
      prev = target;
    } else if (leg.mode === "walk" || LEG_MODE[leg.mode]) {
      const target = leg.to ? pt(leg.to) : pt(d);
      const from = leg.from ? pt(leg.from) : prev;
      // Over real streets once the walk (or ride, or drive) is routed (loadWalks); a
      // straight line until then.
      const path = leg.walk?.path?.length > 1 ? leg.walk.path : [from, target];
      feats.push(line(path, { kind: LEG_MODE[leg.mode] || "walk" }));
      // Where the bike is picked up, parked or docked, and where the car is parked.
      if (LEG_MODE[leg.mode] && leg.to && step < opt.legs.length - 1) {
        stops.push({ type: "Feature", properties: { name: placeName(leg), color: MODES[leg.mode].color }, geometry: { type: "Point", coordinates: pt(leg.to) } });
      }
      prev = target;
    } else {
      const coords = leg.geometry?.length > 1 ? leg.geometry : [pt(leg.board), pt(leg.alight)];
      feats.push(line(coords, { kind: "ride", color: leg.color }));
      stops.push({ type: "Feature", properties: { name: leg.board.name, color: leg.color }, geometry: { type: "Point", coordinates: pt(leg.board) } });
      stops.push({ type: "Feature", properties: { name: leg.alight.name, color: leg.color }, geometry: { type: "Point", coordinates: pt(leg.alight) } });
      prev = pt(leg.alight);
    }
  }
  return { feats, stops };
}

function drawPlan(fit = true) {
  if (!map || !map.getSource("trip") || !state.plan) return;
  const opts = state.plan.options;
  const others = [];
  opts.forEach((opt, i) => {
    if (i === state.selected) return;
    for (const leg of rides(opt)) {
      if (leg.geometry?.length > 1) others.push(lineOf(leg.geometry, { color: leg.color }));
    }
  });
  // A trip with stops: the chosen way for each other leg, faded like the other options.
  state.chain?.legs.forEach((L, i) => {
    const o = chosenOf(L);
    if (i === state.chain.active || !o) return;
    for (const leg of rides(o)) if (leg.geometry?.length > 1) others.push(lineOf(leg.geometry, { color: leg.color }));
  });
  map.getSource("others").setData({ type: "FeatureCollection", features: others });
  drawChainPins();
  const sel = opts[state.selected];
  const { feats, stops } = sel ? optionFeatures(sel) : { feats: [], stops: [] };
  map.getSource("trip").setData({ type: "FeatureCollection", features: feats });
  map.getSource("stops").setData({ type: "FeatureCollection", features: stops });
  drawStepPins(sel, feats);

  // A trip with stops: its start and destination (the stops have numbered pins).
  const ends = state.chain?.points;
  const o = ends ? ends[0] : state.plan.origin, d = ends ? ends[ends.length - 1] : state.plan.destination;
  if (!youMarker) {
    const el = document.createElement("div"); el.className = "you-dot";
    youMarker = new maplibregl.Marker({ element: el });
  }
  if (!destMarker) {
    const el = document.createElement("div"); el.className = "dest-pin";
    destMarker = new maplibregl.Marker({ element: el, anchor: "bottom", offset: [0, 4] });
  }
  youMarker.setLngLat(pt(o)).addTo(map);
  destMarker.setLngLat(pt(d)).addTo(map);

  const legEnds = [state.plan.origin, state.plan.destination].filter(Boolean);
  const b = new maplibregl.LngLatBounds(pt(legEnds[0] || o), pt(legEnds[0] || o));
  b.extend(pt(legEnds[1] || d));
  for (const f of feats) for (const c of f.geometry.coordinates) b.extend(c);
  if (fit) map.fitBounds(b, { duration: reduceMotion ? 0 : 900, maxZoom: 16 });
}

// ------------------------------------------------------------------ walking directions
// The walks of the option a rider looks at, over real streets (/api/trip/walks,
// openrouteservice): the path for the map, the time at a gentle pace, turn-by-turn steps,
// and which station entrance to use. The planner's straight-line guess stays until then,
// and for good if routing isn't available.
const walkRequests = new WeakMap();
function loadWalks(opt) {
  if (!opt || walkRequests.has(opt)) return;
  const plan = state.plan, legs = opt.legs, asks = [], at = [];
  const stopRef = (ride, stop) => (ride && stop?.stop_id ? { agency: ride.agency, stop_id: stop.stop_id } : null);
  legs.forEach((leg, i) => {
    if ((leg.mode !== "walk" && !LEG_MODE[leg.mode]) || leg.airport) return;    // airports have their own directions
    const before = legs[i - 1], after = legs[i + 1];
    const from = leg.from || (before?.mode === "ride" ? before.alight : plan.origin);
    const to = leg.to || plan.destination;
    if (!from || !to) return;
    const walking = leg.mode === "walk";
    asks.push({ from: { lat: from.lat, lon: from.lon }, to: { lat: to.lat, lon: to.lon },
      mode: walking ? "walk" : leg.mode === "drive" ? "drive" : "bike",
      from_stop: walking && before?.mode === "ride" ? stopRef(before, from) : null,
      to_stop: walking && after?.mode === "ride" ? stopRef(after, to) : null });
    at.push(i);
  });
  if (!asks.length) return;
  const req = fetch("/api/trip/walks", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ walks: asks }) }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  walkRequests.set(opt, req);
  req.then((data) => {
    if (!data?.walks) { walkRequests.delete(opt); return; }   // busy or failed: try again next look
    data.walks.forEach((w, k) => { if (w) applyWalk(opt, at[k], w, data.attribution); });
    if (state.plan !== plan) return;               // the rider has searched again
    if (plan.options[state.selected] === opt) drawPlan(false);
    render();
    if (journey.on && journey.opt === opt) refreshJourney();
  });
}

function applyWalk(opt, i, w, attribution) {
  const leg = opt.legs[i];
  leg.walk = { ...w, attribution };
  if (!w.routed) return;                           // entrance names only
  const routed = w.duration_s + (leg.fixed_s || 0);  // + locking the bike, parking the car
  const delta = routed - leg.duration_s;
  leg.duration_s = routed;
  if (leg.mode === "walk") opt.walk_s += delta;
  const firstRide = opt.legs.findIndex((l) => l.mode === "ride");
  if (anytime(opt)) { opt.arrive_at += delta; opt.duration_s = opt.arrive_at - nowS(); }
  else if (i < firstRide) { opt.leave_at -= delta; opt.wait_s -= delta; }
  else if (leg.transfer) leg.wait_s -= delta;
  else opt.arrive_at += delta;
  opt.duration_s = opt.arrive_at - Math.max(opt.leave_at, nowS());
}

// 0.4 mi, or feet when it's short.
function distance(m) {
  const ft = m * 3.281;
  if (ft < 528) return `${Math.max(50, Math.round(ft / 50) * 50)} ft`;
  return `${(m / 1609.34).toFixed(1).replace(/\.0$/, "")} mi`;
}

// The extra lines under a walk step: entrance, elevator, and the turn-by-turn steps.
function walkDetails(leg) {
  const w = leg.walk;
  if (!w) return "";
  const notes = [];
  if (w.exit) notes.push(`Leave the station by ${esc(w.exit)}.`);
  if (w.exit_elevator) notes.push(`Elevator: ${esc(w.exit_elevator)}.`);
  if (w.entrance) notes.push(`Go in at ${esc(w.entrance)}.`);
  if (w.elevator) notes.push(`Elevator: ${esc(w.elevator)}.`);
  const turns = (w.steps || []).map((s) => `<li>${esc(s.text)}${s.distance_m >= 15 ? ` <span class="walk-dist">${distance(s.distance_m)}</span>` : ""}</li>`).join("");
  return (notes.length ? `<br><span class="walk-entrance">${notes.join(" ")}</span>` : "")
    + (turns ? `<details class="walk-turns"><summary>Walking directions</summary><ol>${turns}</ol>
        <p class="walk-credit">${esc(w.attribution || "")}</p></details>` : "");
}

function walkTitle(leg, where) {
  const far = leg.walk?.routed ? ` (${distance(leg.walk.distance_m)})` : "";
  return `Walk ${mins(leg.duration_s)} min${far} to ${where}`;
}

// The bike parking, bikeshare station or parking lot at the end of a leg.
function placeName(leg) {
  if (leg.mode === "bike" && leg.park) return "Bike parking";
  return leg.to?.name || "";
}

// A bike, bikeshare or drive leg as a step of the trip.
function moveStep(leg, idx, legs, plan) {
  const m = Math.max(1, mins(leg.duration_s)), next = legs[idx + 1];
  const far = leg.walk?.routed ? ` (${distance(leg.walk.distance_m)})` : "";
  const where = leg.to?.name || plan.destination.label || "your destination";
  const turns = (leg.walk?.steps || []).map((s) => `<li>${esc(s.text)}${s.distance_m >= 15 ? ` <span class="walk-dist">${distance(s.distance_m)}</span>` : ""}</li>`).join("");
  const label = leg.mode === "drive" ? "Driving directions" : "Bike directions";
  const directions = turns ? `<details class="walk-turns"><summary>${label}</summary><ol>${turns}</ol>
      <p class="walk-credit">${esc(leg.walk.attribution || "")}</p></details>` : "";
  const leaves = next?.mode === "ride" ? ` Your ${isRail(next) ? "train" : "bus"} leaves at <span class="time">${clock(next.board.expected)}</span>.` : "";
  const color = MODES[leg.mode].color;
  if (leg.mode === "drive") {
    const lot = leg.to || {};
    const facts = [lot.cost, lot.spaces ? `${lot.spaces} spaces` : null, lot.operator ? `Run by ${lot.operator}` : null].filter(Boolean).map(esc).join(". ");
    const src = lot.source ? ` <a href="${esc(lot.source)}" target="_blank" rel="noopener noreferrer">Parking details</a>` : "";
    return { cls: "ride", color, html: true, title: `Drive ${m} min${far} to ${lot.name || "the park & ride lot"}`,
      sub: `Includes about 3 minutes to park.${facts ? ` ${facts}.` : ""}${src}${leaves}${directions}` };
  }
  if (leg.mode === "bikeshare") {
    const a = leg.from || {}, b = leg.to || {};
    const bikes = a.bikes != null ? ` (${plural(a.bikes, "bike", "bikes")}${a.ebikes ? `, ${a.ebikes} electric` : ""} there now)` : "";
    const docks = b.docks != null ? ` (${plural(b.docks, "open dock", "open docks")} now)` : "";
    const price = (plan.bikeshare?.prices || []).map((p) => `${esc(p.name ? p.name.toLowerCase().replace(/^\w/, (c) => c.toUpperCase()) : "Price")}: ${esc(p.description)}`).join(" ");
    return { cls: "ride", color, html: true, title: `Capital Bikeshare ${m} min${far} to ${b.name || "the station"}`,
      sub: `Pick up a bike at ${esc(a.name || "the station")}${bikes}, unlock it with the Capital Bikeshare or Lyft app, and dock it at ${esc(b.name || "the station")}${docks}.${price ? ` ${price}` : ""}${leaves}${directions}` };
  }
  if (leg.park) {
    const p = leg.to || {};
    const kind = [p.covered ? "covered" : null, p.capacity ? `${p.capacity} spaces` : null].filter(Boolean).join(", ");
    const near = next?.mode === "walk" ? next.to?.name : legs.find((l, k) => k > idx && l.mode === "ride")?.board.name;
    return { cls: "ride", color, html: true, title: `Bike ${m} min${far} to the bike parking${near ? ` by ${near}` : ""}`,
      sub: `Lock your bike there${kind ? ` (${esc(kind)})` : ""}. Bike parking from OpenStreetMap.${next?.mode === "ride" ? leaves : ""}${directions}` };
  }
  return { cls: "ride", color, html: true, title: `Bike ${m} min${far} to ${where}`, sub: `${leaves.trim()}${directions}` };
}

// Which Metro car stops by the escalator (or elevator) the rider needs next.
function carNote(leg, legs = []) {
  if (leg.car_choices?.length) return airlineNote(leg, legs);
  const c = leg.car;
  return (c?.text ? `<br><span class="car-note">${ICONS.rail}${esc(c.text)}</span>` : "") + station3dLinks(leg, legs);
}

// At an airport where the way out depends on the airline (Reagan National: American at the
// north end, everyone else the south), the rider picks theirs; the choice is remembered.
const AIRLINE_KEY = "dmv.airline";
function savedAirline() {
  try { return localStorage.getItem(AIRLINE_KEY); } catch { return null; }
}
function airlineNote(leg, legs) {
  const ch = leg.car_choices, key = AIRLINE_KEY;
  const saved = savedAirline();
  let pick = ch.findIndex((c) => c.who === saved);
  if (pick < 0) pick = Math.max(0, ch.findIndex((c) => c.default));
  const tabs = ch.map((c, i) => `<button class="airline-btn" type="button" data-airline="${i}" aria-pressed="${i === pick}">${esc(c.who)}</button>`).join("");
  const panels = ch.map((c, i) => `<span class="airline-panel" data-airline-panel="${i}"${i === pick ? "" : " hidden"}><span class="car-note">${ICONS.rail}${esc(c.car.text)}</span>${
    station3dLinks(leg, legs, { only: "alight", car: c.car, who: c.who })}</span>`).join("");
  return `<span class="airline-note" data-airline-key="${esc(key)}"><br><span class="airline-ask">Your airline?</span>`
    + `<span class="airline-pick" role="group" aria-label="Your airline">${tabs}</span>${panels}</span>`
    + station3dLinks(leg, legs, { only: "board" });
}
document.addEventListener("click", (e) => {
  const b = e.target.closest?.("[data-airline]");
  const box = b?.closest(".airline-note");
  if (!box) return;
  const i = b.dataset.airline;
  box.querySelectorAll("[data-airline]").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
  box.querySelectorAll("[data-airline-panel]").forEach((p) => { p.hidden = p.dataset.airlinePanel !== i; });
  try { localStorage.setItem(box.dataset.airlineKey, b.textContent); } catch { /* storage off */ }
  if (state.plan && map?.getSource("trip")) drawPlan(false);     // the walk inside the airport follows it
});

// "See it in 3D" for the stations at either end of a Metro ride that have a model (station3d.js).
function station3dLinks(leg, legs = [], { only = null, car = leg.car, who = null } = {}) {
  const p = leg.platforms, has = window.dmvStation3d?.has, model = window.dmvStation3d?.model;
  if (!p || !has) return "";
  // Changing trains here: the next ride's platform and car, so the guide can draw the way there.
  const nextRide = legs.slice(legs.indexOf(leg) + 1).find((l) => l.mode === "ride");
  const nb = nextRide?.platforms?.board;
  const next = nb && p.alight && model(nb.code) && model(nb.code) === model(p.alight.code)
    ? { at: nb, car: nextRide.car?.car ?? null } : null;
  const out = [];
  if (p.board && has(p.board.code) && only !== "alight") out.push(["board", p.board, `See the platform at ${leg.board.name} in 3D`]);
  if (p.alight && has(p.alight.code) && only !== "board") out.push(["alight", p.alight, who ? "See your way out in 3D" : `See ${leg.alight.name} in 3D`]);
  return out.map(([end, at, label]) => {
    const text = car?.text && who && end === "alight" ? `${who}: ${car.text}` : car?.text;
    const data = { end, at, ...(car ? { car, carText: text } : {}), ...(end === "alight" && next ? { next } : {}) };
    return `<br><button class="btn small quiet st3d-open" type="button" data-st3d="${esc(JSON.stringify(data))}">${ICONS.rail}${esc(label)}</button>`;
  }).join("");
}
document.addEventListener("click", (e) => {
  const b = e.target.closest?.("[data-st3d]");
  if (!b) return;
  e.preventDefault();
  try {
    const data = JSON.parse(b.dataset.st3d);
    window.dmvPanel.minimize();          // on a phone, the map needs the screen
    window.dmvStation3d?.open(data);
    track("station_3d", { search_id: state.searchId, detail: { end: data.end, code: data.at?.code } });
  } catch { /* a malformed button: nothing to open */ }
});

// How the bike rides along on a bus or train (each agency's own rule).
function bikeNote(leg) {
  const b = leg.bike;
  if (!b) return "";
  const how = b.how === "rack" ? "Put your bike on the rack on the front of the bus." : b.how === "inside" ? "Bring your bike on board." : "Bikes are allowed on this trip.";
  const more = b.rules ? `<details class="walk-turns"><summary>${esc(leg.agency_name)}'s bike rules</summary><p>${esc(b.rules)}</p>${b.source ? `<p class="walk-credit"><a href="${esc(b.source)}" target="_blank" rel="noopener noreferrer">From ${esc(leg.agency_name)}'s website</a></p>` : ""}</details>` : "";
  return `<br><span class="bike-note">${ICONS.bike}${how}</span>${more}`;
}

// ------------------------------------------------------------------ search
const fromInput = $("fromInput"), toInput = $("toInput"), suggest = $("suggest");
let activeField = null, suggestItems = [], suggestIndex = -1, searchTimer;
// One round of typing and its pick share a token (Google bills them as one session).
let placesSession = null;
const newSession = () => (crypto.randomUUID ? crypto.randomUUID()
  : Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join(""));

function showSuggestions(field, items, credit = "") {
  activeField = field; suggestItems = items; suggestIndex = -1;
  suggest.innerHTML = items.map((it, i) =>
    `<li role="option" id="sg${i}" aria-selected="false"${it.saved ? ` class="saved kind-${esc(it.saved.kind)}"` : ""}>${it.saved ? `<span class="sg-icon">${KIND[it.saved.kind]?.icon || ""}</span>` : ""}${esc(it.label)}${it.sub ? `<small>${esc(it.sub)}</small>` : ""}</li>`).join("")
    + (credit && items.length ? `<li class="credit-line" role="presentation">Results from ${esc(credit)}</li>` : "");
  suggest.hidden = !items.length;
  placeSuggestions(field);
  field.setAttribute("aria-expanded", String(!!items.length));
  [...suggest.children].slice(0, items.length).forEach((li, i) => li.addEventListener("mousedown", (e) => { e.preventDefault(); pick(i); }));
}

// The list opens right under the field being typed in (From, a stop, or Where to), not at
// the foot of the form, where it would land below Your places and the modes.
function placeSuggestions(field) {
  const box = field.closest(".field") || field, form = suggest.offsetParent;
  if (!form) return;
  const top = box.getBoundingClientRect().bottom - form.getBoundingClientRect().top + form.scrollTop;
  suggest.style.top = `${Math.round(top + 4)}px`;
}

function hideSuggestions() {
  suggest.hidden = true; suggestItems = [];
  for (const f of [fromInput, toInput, ...stopInputs()]) f.setAttribute("aria-expanded", "false");
}

// Saved places as suggestions: all of them before typing, the matching ones after.
function savedSuggestions(q = "") {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  return sortPlaces(state.saved)
    .filter(({ p, s }) => !s.past && words.every((w) => `${p.name} ${p.address || ""}`.toLowerCase().includes(w)))
    .slice(0, q ? 3 : 8)
    .map(({ p, s }) => ({ label: p.name, sub: [KIND[p.kind]?.name, s.badge].filter(Boolean).join(", "), saved: p }));
}

function onType(field) {
  clearTimeout(searchTimer);
  const q = field.value.trim();
  if (field === fromInput) state.from = q.toLowerCase() === "my location" ? null : state.from;
  const stop = stopOf(field);
  if (stop) { stop.text = field.value; if (stop.place && stop.place.label !== field.value) stop.place = null; }
  if (q.length < 3 || q.toLowerCase() === "my location") {   // nothing typed yet
    const mine = savedSuggestions();
    showSuggestions(field, field === fromInput ? [{ label: "My location", me: true }, ...mine] : mine);
    return;
  }
  searchTimer = setTimeout(async () => {
    try {
      placesSession ||= newSession();
      const r = await fetch(`/api/geocode?q=${encodeURIComponent(q)}&session=${placesSession}`);
      const data = await r.json();
      // Google results bring their own second line; geocode.maps.co ones get one here.
      const items = (data.results || []).map((x) => ({ ...x, sub: "sub" in x ? x.sub : x.full_label && x.full_label !== x.label ? x.full_label.split(",").slice(-4, -2).join(",").trim() : "" }));
      const found = items.length;
      items.unshift(...savedSuggestions(q));
      if (field === fromInput) items.unshift({ label: "My location", me: true });
      if (!items.length && data.message) items.push({ label: data.message, disabled: true });
      if (document.activeElement === field) showSuggestions(field, items, found ? data.attribution : "");
    } catch (_) { /* keep typing; nothing to show */ }
  }, 380);
}

async function pick(i) {
  const it = suggestItems[i];
  if (!it || it.disabled) return;
  const field = activeField;
  hideSuggestions();
  if (it.saved) {
    placesSession = null;
    track("saved_place_used", { detail: { field: field === fromInput ? "from" : "to", kind: it.saved.kind, from: "suggestion" } });
    if (stopOf(field)) return setStop(field, savedPoint(it.saved));
    return field === fromInput ? startFrom(savedPoint(it.saved)) : goTo(savedPoint(it.saved));
  }
  if (!it.me && it.place_id && it.lat == null) {
    // A Places suggestion: ask where it is (this also closes the typing session).
    try {
      const r = await fetch(`/api/place?id=${encodeURIComponent(it.place_id)}&session=${placesSession || ""}`);
      const data = await r.json();
      if (!r.ok) throw new Error(data.message);
      Object.assign(it, { lat: data.lat, lon: data.lon, kind: it.kind || data.kind });
    } catch (err) {
      showSuggestions(field, [{ label: err.message || "Couldn't find that place. Please try another suggestion.", disabled: true }]);
      return;
    }
  }
  placesSession = null;
  if (stopOf(field)) {
    if (it.me) return;
    track("suggestion_picked", { detail: { field: "stop", kind: it.kind || "" } });
    return setStop(field, { lat: it.lat, lon: it.lon, label: it.label, source: "suggestion", kind: it.kind, address: it.full_label });
  }
  if (field === fromInput) {
    if (it.me) { state.from = null; fromInput.value = "My location"; }
    else { state.from = { lat: it.lat, lon: it.lon, label: it.label, source: "suggestion", kind: it.kind, address: it.full_label }; fromInput.value = it.label; }
    track("suggestion_picked", { detail: { field: "from", kind: it.me ? "my_location" : (it.kind || "") } });
    if (state.to) planTrip(); else toInput.focus();
  } else {
    state.to = { lat: it.lat, lon: it.lon, label: it.label, source: "suggestion", kind: it.kind, address: it.full_label };
    track("suggestion_picked", { detail: { field: "to", kind: it.kind || "" } });
    toInput.value = it.label;
    toInput.blur();
    planTrip();
  }
}

// A stop along the way was chosen: plan (or plan again) once there's a destination.
function setStop(field, place) {
  const stop = stopOf(field);
  stop.place = place; stop.text = place.label;
  field.value = place.label;
  field.blur();
  if (state.to) planTrip();
  else toInput.focus();
}

function onKey(e) {
  if (suggest.hidden || !suggestItems.length) return;
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    suggestIndex = (suggestIndex + (e.key === "ArrowDown" ? 1 : -1) + suggestItems.length) % suggestItems.length;
    [...suggest.children].slice(0, suggestItems.length).forEach((li, i) => li.setAttribute("aria-selected", String(i === suggestIndex)));
    e.target.setAttribute("aria-activedescendant", `sg${suggestIndex}`);
  } else if (e.key === "Enter") {
    e.preventDefault(); pick(suggestIndex >= 0 ? suggestIndex : 0);
  } else if (e.key === "Escape") { hideSuggestions(); }
}

// The start, the destination and each stop along the way search places the same way.
function wireField(f) {
  f.addEventListener("input", () => onType(f));
  f.addEventListener("focus", () => {
    if (f === fromInput && f.value === "My location") f.select();
    const chosen = f === fromInput ? state.from : f === toInput ? state.to : stopOf(f)?.place;
    if (!chosen || chosen.label !== f.value) onType(f);   // don't re-search a chosen place
  });
  f.addEventListener("keydown", onKey);
  f.addEventListener("blur", () => setTimeout(hideSuggestions, 120));
}
[fromInput, toInput].forEach(wireField);

// ------------------------------------------------------------------ full-screen typing
// Searching or chatting on a phone: the panel takes the whole screen above the keyboard.
// One rule decides it, from where the cursor is once focus has settled, so moving from
// one field to another (say "Where to?" to the chat box) never flickers:
//  - tapped into a search field or the chat box: full-screen when the tap is over (its
//    click), so the layout doesn't move under the finger; tabbed in: right away;
//  - the cursor left them (and isn't on a button beside them): back to the tall panel.
const TYPING = "#fromInput, #toInput, .stop-input, #chatInput";
let tapping = null, settle = null;
function setFullscreen(on) {
  if (!isPhone() || document.body.classList.contains("fullscreen") === on) return;
  if (on) { setMin(false, { focus: false }); setTall(true); }
  document.body.classList.toggle("fullscreen", on);
  fitKeyboard();
  window.dispatchEvent(new CustomEvent("dmv:fullscreen", { detail: { on } }));
}
document.addEventListener("pointerdown", (e) => { tapping = e.target.closest?.(TYPING) || null; }, true);
document.addEventListener("click", (e) => {
  const field = e.target.closest?.(TYPING);
  if (field && field === tapping && document.activeElement === field) setFullscreen(true);
  tapping = null;
}, true);
document.addEventListener("focusin", (e) => {
  clearTimeout(settle);
  if (e.target.matches?.(TYPING) && tapping !== e.target) setFullscreen(true);
});
document.addEventListener("focusout", () => {
  clearTimeout(settle);
  settle = setTimeout(() => {
    const el = document.activeElement;
    if (el?.matches?.(TYPING) || el?.closest?.(".where, .composer")) return;
    setFullscreen(false);
  }, 200);
});

// Full-screen fits the space above the keyboard (where the browser reports it), so the
// chat box and the newest messages stay in sight while typing.
function fitKeyboard() {
  const vv = window.visualViewport, root = document.documentElement.style;
  if (!vv || !document.body.classList.contains("fullscreen")) {
    root.removeProperty("--vvh"); root.removeProperty("--vvt"); root.removeProperty("--kb");
    return;
  }
  root.setProperty("--vvh", `${Math.round(vv.height)}px`);
  root.setProperty("--vvt", `${Math.round(vv.offsetTop)}px`);
  // How much of the page the keyboard covers: the sheet stays anchored to the bottom and
  // rises by this much, so it slides (a switch to top-anchored can't be animated).
  root.setProperty("--kb", `${Math.max(0, Math.round(innerHeight - vv.height - vv.offsetTop))}px`);
}
window.visualViewport?.addEventListener("resize", fitKeyboard);
window.visualViewport?.addEventListener("scroll", fitKeyboard);
$("whereForm").addEventListener("submit", (e) => e.preventDefault());

$("swapBtn").addEventListener("click", () => {
  const from = state.from, to = state.to;
  if (!to) return;
  state.from = to; fromInput.value = to.label;
  state.to = from || (state.me ? { ...state.me, label: "My location" } : null);
  toInput.value = from ? from.label : (state.me ? "My location" : "");
  state.stops.reverse(); renderStops();
  track("swap_places");
  if (state.to) planTrip();
});

function locate() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(new Error("unsupported"));
    navigator.geolocation.getCurrentPosition(
      (p) => { state.me = { lat: p.coords.latitude, lon: p.coords.longitude, label: "My location", source: "my_location" }; resolve(state.me); },
      (err) => { track("location_denied", { detail: { code: err?.code ?? 0 } }); reject(err); },
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 60000 });
  });
}

$("useLoc").addEventListener("click", async () => {
  state.from = null; fromInput.value = "My location";
  try {
    await locate();
    track("location_used");
    if (map) map.flyTo({ center: pt(state.me), zoom: 15, duration: reduceMotion ? 0 : 900 });
    if (state.to) planTrip(); else toInput.focus();
  } catch (_) {
    showNotice("Location is turned off for this site. Type a starting point instead.");
    fromInput.value = ""; fromInput.focus();
  }
});

// A trip the assistant found ("show_trip" from the chat): fill in the ends and plan it.
// Its places are labelled "assistant" (or "saved"), so their names stay out of the log.
function show(evt) {
  const end = (p) => p && { lat: p.lat, lon: p.lon, label: p.label, source: p.saved ? "saved" : "assistant", address: p.address };
  if (!evt.to) return;
  state.from = end(evt.from); state.to = end(evt.to);
  fromInput.value = state.from ? state.from.label : "My location";
  toInput.value = state.to.label;
  // Stops along the way and a time, when the rider asked for them.
  state.stops = (evt.stops || []).slice(0, MAX_STOPS).map((st) => ({ place: end(st), stay: st.stay_min ?? 30, text: st.label }));
  renderStops();
  setWhen(evt.when?.at ? { mode: evt.when.mode, at: evt.when.at } : { mode: "now", at: null });
  track("assistant_trip", { detail: { stops: state.stops.length, timing: state.when.mode } });
  planTrip();
}

// ------------------------------------------------------------------ saved places
// Quick picks under "Where to?" and pins on the map (the list itself is in account.js).
function goTo(point) {
  state.to = point; toInput.value = point.label;
  hideSuggestions(); toInput.blur();
  planTrip();
}
function startFrom(point) {
  state.from = point; fromInput.value = point.label;
  hideSuggestions();
  if (state.to) planTrip(); else toInput.focus();
}
// "Clear": the trip leaves the map (the route and pins, the live times, the link in the
// address bar) and the search fields are empty again, ready for a new trip. Its card
// folds into a summary in the chat with "Check again", like an earlier search. "Start
// over" removes those and the conversation as well.
function clearTrip({ focus = true } = {}) {
  if (journey.on) endJourney({ restore: false });
  const had = Boolean(state.plan || block);
  stopLive();
  if (block) freeze(block, { cleared: true });
  block = null; results = null;
  state.plan = null; state.selected = null; state.view = "list"; state.searchId = null;
  state.to = null; state.from = null;
  chainRun++; state.chain = null; state.stops = []; renderStops(); drawChainPins();
  toInput.value = ""; fromInput.value = "My location";
  if (map?.getSource("trip")) {
    const none = { type: "FeatureCollection", features: [] };
    for (const id of ["others", "trip", "stops"]) map.getSource(id)?.setData(none);
  }
  drawStepPins(null, []);
  destMarker?.remove(); youMarker?.remove();
  syncUrl();
  updatePeek();
  window.dispatchEvent(new CustomEvent("dmv:thread"));
  if (had) { track("trip_cleared"); announce("Trip cleared. Where to next?"); }
  if (focus && !isPhone()) toInput.focus();
}
// A saved trip (My places > Trips, account.js): what the rider set, not the times. Opened
// again, it's planned from that moment (leaving now, with live times) unless they pick
// a time.
function tripToSave() {
  const ends = block?.ends;
  if (!ends?.to) return null;
  const pt = (p) => p && { lat: p.lat, lon: p.lon, label: p.label, address: p.address || null };
  const stops = (block.stops || []).map((st) => ({ ...pt(st.place), stay_min: st.stay }));
  const name = `${ends.to.label}${stops.length ? ` via ${stops.map((st) => st.label).join(", ")}` : ""}`;
  return { name: name.slice(0, 80), from: pt(ends.from), stops, to: pt(ends.to) };
}
function saveTrip() {
  const trip = tripToSave();
  if (!trip) return;
  track("trip_save_clicked", { search_id: state.searchId, detail: { stops: trip.stops.length } });
  window.dmvAccount?.saveTrip(trip);
}
function loadTrip(trip) {
  const end = (p) => p && { lat: p.lat, lon: p.lon, label: p.label, address: p.address, source: "saved" };
  state.from = end(trip.from); state.to = end(trip.to);
  fromInput.value = state.from ? state.from.label : "My location";
  toInput.value = state.to.label;
  state.stops = (trip.stops || []).map((st) => ({ place: end(st), stay: st.stay_min ?? 30, text: st.label }));
  renderStops();
  setWhen({ mode: "now", at: null });
  track("saved_trip_opened", { detail: { stops: state.stops.length } });
  planTrip();
}
window.dmvTrip = { goTo, startFrom, show, screen, clear: clearTrip, load: loadTrip };

function renderQuick() {
  const box = $("quickPlaces");
  const picks = sortPlaces(state.saved).filter(({ s }) => s.active).slice(0, 10);
  box.hidden = !picks.length;
  box.innerHTML = picks.length ? `<span class="quick-label" id="quickLabel">Your places</span>
    <div class="quick-row" role="group" aria-labelledby="quickLabel">${picks.map(({ p, s }) => `
      <button class="quick-chip kind-${esc(p.kind)}" type="button" data-id="${p.id}" aria-label="Go to ${esc(p.name)}${s.badge ? `, ${esc(s.badge)}` : ""}">
        ${KIND[p.kind]?.icon || ""}<span>${esc(p.name)}</span>${s.badge ? `<small>${esc(s.badge)}</small>` : ""}</button>`).join("")}</div>` : "";
  box.querySelectorAll(".quick-chip").forEach((b) => b.addEventListener("click", () => {
    const p = state.saved.find((x) => x.id === +b.dataset.id);
    if (!p) return;
    track("saved_place_used", { detail: { field: "to", kind: p.kind, from: "quick" } });
    goTo(savedPoint(p));
  }));
}

function drawSaved() {
  if (!map) return;
  savedMarkers.forEach((m) => m.remove()); savedMarkers = [];
  savedPopup?.remove();
  for (const { p, s } of sortPlaces(state.saved)) {
    if (s.past) continue;
    const el = document.createElement("button");
    el.type = "button";
    el.className = `saved-pin kind-${p.kind}`;
    el.innerHTML = KIND[p.kind]?.icon || "";
    el.setAttribute("aria-label", `Your place: ${p.name}`);
    el.addEventListener("click", (e) => { e.stopPropagation(); showSavedPopup(p, s); });
    savedMarkers.push(new maplibregl.Marker({ element: el }).setLngLat([p.lon, p.lat]).addTo(map));
  }
}

function showSavedPopup(p, s) {
  track("saved_place_pin", { detail: { kind: p.kind } });
  const box = document.createElement("div");
  box.className = "saved-popup";
  box.innerHTML = `<strong>${esc(p.name)}</strong><small>${esc([KIND[p.kind]?.name, s.badge].filter(Boolean).join(", "))}</small>
    <div class="popup-actions"><button class="btn small primary" type="button" data-act="to">Go here</button>
    <button class="btn small quiet" type="button" data-act="from">Start here</button></div>`;
  box.addEventListener("click", (e) => {
    const act = e.target.closest("button")?.dataset.act;
    if (!act) return;
    savedPopup?.remove();
    track("saved_place_used", { detail: { field: act, kind: p.kind, from: "pin" } });
    if (act === "to") goTo(savedPoint(p)); else startFrom(savedPoint(p));
  });
  savedPopup?.remove();
  savedPopup = new maplibregl.Popup({ offset: 18, closeButton: true, maxWidth: "260px" })
    .setLngLat([p.lon, p.lat]).setDOMContent(box).addTo(map);
  placePopup(map, savedPopup, box);
  box.querySelector("button")?.focus({ preventScroll: true });
}

// "Save" on the trip card, when the site has accounts (known once /api/account answers,
// which can be after a trip from a link is already on screen).
function addSaveButton(b) {
  if (!b || !state.accounts || b.querySelector(".trip-save")) return;
  const btn = document.createElement("button");
  btn.className = "trip-save"; btn.type = "button";
  btn.setAttribute("aria-label", "Save this trip to My places, to plan it again any time");
  btn.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linejoin="round" aria-hidden="true"><path d="M6 3h12v18l-6-4-6 4z"/></svg>Save`;
  btn.addEventListener("click", () => saveTrip());
  b.querySelector(".trip-clear").before(btn);
}

window.addEventListener("dmv:places", (e) => {
  state.saved = e.detail.places || [];
  state.accounts = Boolean(e.detail.enabled || e.detail.signedIn);
  addSaveButton(block);
  renderQuick(); drawSaved();
  if (state.plan && state.view === "list") render();
});

// ------------------------------------------------------------------ trip cards
// The newest search is a live card in the thread; earlier ones fold into a summary with
// "Check again".
let block = null, results = null;

function newBlock() {
  if (block) freeze(block);
  block = document.createElement("section");
  block.className = "trip-block";
  block.ends = { from: state.from, to: state.to };
  block.stops = activeStops().map((st) => ({ ...st }));
  block.when = { ...state.when };
  block.at = new Date();
  const via = block.stops.length ? `, via ${block.stops.map((st) => st.place.label).join(" and ")}` : "";
  const from = (state.from?.label || "My location") + via;
  block.setAttribute("aria-label", `Trips to ${state.to.label}`);
  block.innerHTML = `<div class="trip-head">${ICONS.route}<div class="trip-ends">
      <strong>${esc(state.to.label)}</strong><small>From ${esc(from)}</small></div>
      <button class="trip-clear" type="button" aria-label="Clear this trip from the map">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>Clear</button></div>
    <div class="trip-body"></div>`;
  block.querySelector(".trip-clear").addEventListener("click", () => clearTrip());
  addSaveButton(block);
  results = block.querySelector(".trip-body");
  append(block, { top: true });
  if (journey.on) endJourney({ restore: false });
  window.dmvPanel?.show();
  window.dmvPanel?.lower();
}

function freeze(el, { cleared = false } = {}) {
  el.classList.add("past");
  el.querySelector(".trip-clear")?.remove();
  const n = el.chain ? (el.chain.legs.every((l) => chosenOf(l)) ? 1 : 0) : el.plan?.options?.length || 0;
  const when = (cleared ? new Date() : el.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const body = el.querySelector(".trip-body");
  const said = cleared ? "Cleared" : el.chain ? (n ? "Trip with stops planned" : "No trip found") : n ? `${plural(n, "way", "ways")} to go` : "No trips found";
  body.innerHTML = `<p class="trip-past">${said} at ${esc(when)}.</p>
    <button class="btn small quiet" type="button">Check again</button>`;
  body.querySelector("button").addEventListener("click", () => {
    state.from = el.ends.from; state.to = el.ends.to;
    fromInput.value = state.from?.label || "My location"; toInput.value = state.to.label;
    state.stops = (el.stops || []).map((st) => ({ ...st })); renderStops();
    setWhen(el.when || { mode: "now", at: null });
    el.remove();
    planTrip();
  });
}

// A notice with no trip card yet (e.g. location is off) goes in the thread on its own.
function showNotice(text, extraHtml = "") {
  if (!results) {
    const el = document.createElement("div");
    el.className = "msg notice";
    el.textContent = text;
    append(el);
    return;
  }
  results.innerHTML = `<div class="notice">${esc(text)}${extraHtml}</div>`;
}

// What's on screen, for the assistant: "the trip I'm looking at" means this one.
function describe(opt) {
  const parts = [`leave ${clock(opt.leave_at)}`];
  for (const leg of opt.legs) {
    if (leg.mode === "walk") {
      const m = mins(leg.duration_s);
      if (m) parts.push(`walk ${m} min${leg.to ? ` to ${leg.to.name}` : ""}`);
    } else if (LEG_MODE[leg.mode]) {
      const what = leg.mode === "drive" ? "drive" : leg.mode === "bikeshare" ? "Capital Bikeshare" : leg.park ? "bike (then park it)" : "bike";
      parts.push(`${what} ${mins(leg.duration_s)} min${leg.to?.name ? ` to ${leg.to.name}` : ""}`);
    } else {
      const live = leg.live ? (leg.delay_s >= 60 ? `live, ${mins(leg.delay_s)} min late` : "live") : "scheduled";
      const also = (leg.also || []).map((a) => `${routeLabel({ ...a, route_type: leg.route_type })} at ${clock(a.board_expected)}`);
      parts.push(`${leg.agency_name} ${routeLabel(leg)}${leg.headsign ? ` toward ${leg.headsign}` : ""} from ${leg.board.name} at ${clock(leg.board.expected)} to ${leg.alight.name} at ${clock(leg.alight.expected)} (${live})${also.length ? `, or ${also.join(", ")}` : ""}`);
    }
  }
  parts.push(`arrive ${clock(opt.arrive_at)}`);
  if (opt.fare_estimate != null) parts.push(`about $${opt.fare_estimate.toFixed(2)}`);
  return parts.join("; ");
}

function screen() {
  if (!block || !state.plan) return null;
  const opt = state.plan.options?.[state.selected];
  const out = {
    from: block.ends.from?.label || "the rider's current location",
    to: block.ends.to.label,
    options: state.plan.options?.length || 0,
    selected: opt ? describe(opt) : null,
  };
  if (state.plan.timing?.mode && state.plan.timing.mode !== "now") out.timing = whenText({ mode: state.plan.timing.mode, at: state.plan.timing.at });
  const chain = state.chain;
  if (chain) {
    out.stops = chain.points.slice(1, -1).map((p) => `${p.label} (${stayLabel(p.stay_min || 0)} there)`);
    out.leg_on_screen = `${chain.active + 1} of ${chain.legs.length}: ${chain.points[chain.active].label || "start"} to ${chain.points[chain.active + 1].label}`;
    out.whole_trip = chain.legs.map((L, i) => {
      const o = chosenOf(L);
      return o ? `leg ${i + 1}: ${describe(o)}` : `leg ${i + 1}: not planned`;
    });
  }
  return out;
}

// ------------------------------------------------------------------ planning
async function planTrip() {
  if (!state.to) return;
  if (activeStops().length) return planChain();
  chainRun++;
  state.chain = null;
  drawChainPins();
  newBlock();
  const card = block;
  let from = state.from;
  if (!from) {
    results.innerHTML = `<div class="status-line">Finding where you are…</div>`;
    try { from = await locate(); }
    catch (_) {
      showNotice("Location is turned off for this site. Type a starting point instead.");
      fromInput.value = ""; fromInput.focus(); return;
    }
  }
  if (card !== block) return;   // a newer search started meanwhile
  results.innerHTML = `<div class="status-line">Checking departures near you…</div>`;
  stopLive();
  syncUrl();
  let data;
  try {
    const r = await fetch("/api/trip", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ from, to: state.to, ...whenBody() }),
    });
    data = await r.json();
  } catch (_) {
    if (card === block) showNotice("Couldn't reach the trip planner. Check your connection and try again.");
    return;
  }
  if (card !== block) return;
  data.transit = data.options || [];
  state.plan = data; state.selected = data.options?.length ? 0 : null; state.view = "list";
  state.note = null; lastPlanned = nowS();
  state.searchId = data.search_id || null;
  block.plan = data;
  pin(block);   // the options just arrived: bring the card into view
  announce(data.options?.length ? `${plural(data.options.length, "way", "ways")} to go to ${state.to.label}.` : (data.notice || "No trips found."));
  render();
  drawPlan();
  startLive();
  loadWalks(data.options?.[0]);
  if (state.modes.size) fetchModes(data, block);
}

// ------------------------------------------------------------------ stops and times
// When to travel (leave now, depart at, arrive by) and stops along the way ("Add stop",
// up to three, each with the time spent there). A trip with stops is planned by
// /api/trip/chain (planning/timed.py), which sends each leg as soon as it's planned: the
// legs show as a timeline above the options, one leg's options at a time (tap a leg).
// Choosing another way for a leg re-times the legs after it, and the timeline says how
// much of the time at each stop that leaves.
const MAX_STOPS = 3;
const STAYS = [5, 10, 15, 20, 30, 45, 60, 90, 120, 150, 180, 240, 300, 360, 480];
state.stops = [];                          // {place, stay (minutes), text}
state.when = { mode: "now", at: null };    // at: epoch seconds
state.chain = null;                        // the trip with stops on screen
const stopFields = $("stopFields");
const stopInputs = () => [...stopFields.querySelectorAll(".stop-input")];
const activeStops = () => state.stops.filter((s) => s.place);
const stopOf = (field) => (field?.dataset.stop != null ? state.stops[+field.dataset.stop] : null);

function stayLabel(m) {
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60), r = m % 60;
  return r ? `${h} hr ${r} min` : `${h} hr`;
}
function duration(s) {
  const m = mins(s);
  return m < 60 ? `${m} min` : stayLabel(m);
}

function renderStops({ focus = null } = {}) {
  stopFields.innerHTML = state.stops.map((s, i) => {
    const stays = STAYS.includes(s.stay) ? STAYS : [...STAYS, s.stay].sort((a, b) => a - b);
    return `<div class="field stop-field">
      <span class="dot stop" aria-hidden="true">${i + 1}</span>
      <label class="visually-hidden" for="stopInput${i}">Stop ${i + 1}</label>
      <input id="stopInput${i}" class="stop-input" data-stop="${i}" placeholder="Add a stop: search a place"
             value="${esc(s.place?.label || s.text || "")}" role="combobox" aria-autocomplete="list"
             aria-expanded="false" aria-controls="suggest" />
      <button class="stop-remove" type="button" data-remove="${i}" aria-label="Remove stop ${i + 1}${s.place ? `, ${esc(s.place.label)}` : ""}">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg></button>
      <label class="stay"><span class="stay-word">Time there</span>
        <select data-stay="${i}" aria-label="Time at stop ${i + 1}" title="Time there">${stays.map((m) => `<option value="${m}"${m === s.stay ? " selected" : ""}>Stay ${stayLabel(m)}</option>`).join("")}</select></label>
    </div>`;
  }).join("");
  stopInputs().forEach(wireField);
  $("addStop").hidden = state.stops.length >= MAX_STOPS;
  $("addStopText").textContent = state.stops.length ? "Add another stop" : "Add stop";
  $("whereForm").classList.toggle("has-stops", state.stops.length > 0);
  if (focus != null) stopInputs()[focus]?.focus();
}

let replanTimer = null;
function replanSoon() {
  clearTimeout(replanTimer);
  replanTimer = setTimeout(() => { if (state.to) planTrip(); }, 450);
}

$("addStop").addEventListener("click", () => {
  if (state.stops.length >= MAX_STOPS) return;
  state.stops.push({ place: null, stay: 30, text: "" });
  track("stop_added", { detail: { stops: state.stops.length } });
  renderStops({ focus: state.stops.length - 1 });
});
stopFields.addEventListener("change", (e) => {
  const sel = e.target.closest("select[data-stay]");
  if (!sel) return;
  const s = state.stops[+sel.dataset.stay];
  s.stay = +sel.value;
  track("stop_time_set", { detail: { minutes: s.stay } });
  if (s.place) replanSoon();
});
stopFields.addEventListener("click", (e) => {
  const rm = e.target.closest("[data-remove]");
  if (!rm) return;
  const [gone] = state.stops.splice(+rm.dataset.remove, 1);
  renderStops();
  announce(`Stop removed.${state.stops.length ? "" : " The trip goes straight there."}`);
  if (gone?.place && state.to) planTrip();
  else (stopInputs()[+rm.dataset.remove] || $("addStop")).focus();
});

// ---- when to travel
const whenPanel = $("whenPanel"), whenBtn = $("whenBtn");
const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
function dayName(epoch) {
  const d = new Date(epoch * 1000), today = new Date();
  const days = Math.round((new Date(d).setHours(0, 0, 0, 0) - new Date(today).setHours(0, 0, 0, 0)) / 86400000);
  if (days === 0) return "today";
  if (days === 1) return "tomorrow";
  return d.toLocaleDateString([], days < 7 ? { weekday: "long" } : { weekday: "short", month: "short", day: "numeric" });
}
// "9:30 AM", "tomorrow 9:30 AM", "Saturday 9:30 AM"
const dayClock = (epoch) => (dayName(epoch) === "today" ? clock(epoch) : `${dayName(epoch)} ${clock(epoch)}`);
function whenText(w = state.when) {
  if (w.mode === "now" || !w.at) return "Leave now";
  return `${w.mode === "depart" ? "Depart" : "Arrive by"} ${dayClock(w.at)}`;
}
function whenMode() { return whenPanel.querySelector("input[name=whenMode]:checked").value; }
function fillWhen() {
  const w = state.when;
  const at = w.at && w.mode !== "now" ? new Date(w.at * 1000)
    : new Date(Math.ceil((Date.now() + 30 * 60000) / 900000) * 900000);   // half an hour on
  const days = [];
  for (let k = 0; k < 14; k++) {
    const d = new Date(); d.setHours(12, 0, 0, 0); d.setDate(d.getDate() + k);
    days.push(`<option value="${ymd(d)}">${k === 0 ? "Today" : k === 1 ? "Tomorrow" : d.toLocaleDateString([], { weekday: "long", month: "short", day: "numeric" })}</option>`);
  }
  $("whenDay").innerHTML = days.join("");
  $("whenDay").value = ymd(at);
  $("whenTime").value = `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
  whenPanel.querySelector(`input[value=${w.at ? w.mode : "now"}]`).checked = true;
  showWhenAt();
}
function showWhenAt() {
  const mode = whenMode();
  $("whenAt").hidden = mode === "now";
  $("whenNote").classList.remove("warn");
  $("whenNote").textContent = mode === "now" ? "Trips leaving now, with live times where agencies publish them."
    : mode === "depart" ? "Trips leaving after this time, from the agencies' timetables."
    : "Trips that get you there by this time, leaving as late as they can.";
}
function setWhenOpen(open) {
  if (open) fillWhen();
  if (open && isPhone()) { setMin(false, { focus: false }); setTall(true); }   // room for it
  whenPanel.hidden = !open;
  whenPanel.closest(".where").classList.toggle("when-open", open);
  whenBtn.setAttribute("aria-expanded", String(open));
  if (!open) return;
  whenPanel.querySelector("input[name=whenMode]:checked").focus({ preventScroll: true });
  requestAnimationFrame(() => whenPanel.scrollIntoView({ block: "nearest", behavior: "smooth" }));
}
whenBtn.addEventListener("click", () => setWhenOpen(whenPanel.hidden));
// Typing a place: the suggestions need the room, and the time waits.
document.addEventListener("focusin", (e) => {
  if (!whenPanel.hidden && e.target.matches?.("#fromInput, #toInput, .stop-input")) setWhenOpen(false);
});
whenPanel.addEventListener("change", (e) => { if (e.target.name === "whenMode") showWhenAt(); });
whenPanel.addEventListener("keydown", (e) => {
  if (e.key === "Escape") { e.stopPropagation(); setWhenOpen(false); whenBtn.focus(); }
});
$("whenDone").addEventListener("click", () => {
  const mode = whenMode();
  let next = { mode: "now", at: null };
  if (mode !== "now") {
    const [y, mo, d] = $("whenDay").value.split("-").map(Number);
    const [h, mi] = ($("whenTime").value || "09:00").split(":").map(Number);
    const at = new Date(y, mo - 1, d, h, mi).getTime() / 1000;
    if (at < nowS() + 60) {
      $("whenNote").textContent = "That time has already passed. Pick a later time, or Leave now.";
      $("whenNote").classList.add("warn");
      return;
    }
    next = { mode, at };
  }
  setWhen(next);
  setWhenOpen(false);
  whenBtn.focus();
  track("trip_time_set", { detail: { mode: next.mode, hours_ahead: next.at ? Math.round((next.at - nowS()) / 3600) : 0 } });
  if (state.to) planTrip();
});
function setWhen(w) {
  state.when = w;
  $("whenLabel").textContent = whenText(w);
  whenBtn.classList.toggle("set", w.mode !== "now");
}
// What /api/trip and /api/trip/chain are told. A departure time that has passed since it
// was picked is "leave now"; an arrival time is kept (the planner says if it has passed).
function whenBody() {
  const w = state.when;
  if (w.mode === "now" || !w.at) return {};
  if (w.mode === "depart") return w.at > nowS() + 60 ? { depart_at: Math.round(w.at) } : {};
  return { arrive_by: Math.round(w.at) };
}
// The list's heading for a trip at another time.
function timingNote(plan, n) {
  const t = plan.timing;
  if (!t || t.mode === "now") return null;
  if (t.mode === "arrive") return `${plural(n, "way", "ways")} to arrive by ${dayClock(t.at)}, the latest to leave first.`;
  return `${plural(n, "way", "ways")} to go, leaving after ${dayClock(t.at)}.`;
}

// ---- a trip with stops
let chainRun = 0;
const chosenOf = (leg) => (leg && leg.chosen != null ? leg.plan.options?.[leg.chosen] || null : null);
const endOf = (p) => ({ lat: p.lat, lon: p.lon, label: p.label, source: p.source, address: p.address });

async function planChain({ fromLeg = 0, startAt = null, refresh = false } = {}) {
  const again = fromLeg > 0 || refresh;
  const run = ++chainRun;
  let chain = state.chain;
  if (!again) {
    newBlock();
    const card = block;
    let from = state.from;
    if (!from) {
      results.innerHTML = `<div class="status-line">Finding where you are…</div>`;
      try { from = await locate(); }
      catch (_) {
        showNotice("Location is turned off for this site. Type a starting point instead.");
        fromInput.value = ""; fromInput.focus(); return;
      }
    }
    if (card !== block || run !== chainRun) return;
    const stops = activeStops();
    const points = [endOf(from), ...stops.map((s) => ({ ...endOf(s.place), stay_min: s.stay })), endOf(state.to)];
    chain = state.chain = { points, legs: points.slice(1).map(() => null), active: 0, pending: true,
      timing: null, notice: null, when: { ...state.when }, shown: false };
    block.chain = chain;
    state.plan = null; state.selected = null; state.view = "list"; state.note = null;
    stopLive();
    syncUrl();
    render();
  } else {
    chain.previous = chain.legs.slice(fromLeg);
    for (let i = fromLeg; i < chain.legs.length; i++) chain.legs[i] = null;
    chain.pending = true;
    if (fromLeg === 0) { chain.active = 0; chain.shown = false; state.plan = null; stopLive(); }
    render();
  }
  const card = block;
  const body = {
    stops: chain.points.map((p) => ({ lat: p.lat, lon: p.lon, label: p.label || "", source: p.source || null, stay_min: p.stay_min ?? null })),
    ...(fromLeg > 0 ? { from_leg: fromLeg, start_at: Math.round(startAt) } : whenBody()),
    ...(refresh ? { refresh: true } : {}),
  };
  const stale = () => run !== chainRun || state.chain !== chain || card !== block;
  let r;
  try {
    r = await fetch("/api/trip/chain", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  } catch (_) {
    if (!stale()) chainFailed(chain, "Couldn't reach the trip planner. Check your connection and try again.");
    return;
  }
  if (stale()) return;
  if (!r.ok) {
    const d = await r.json().catch(() => ({}));
    chainFailed(chain, d.notice || "Couldn't plan that trip. Please try again.");
    return;
  }
  const reader = r.body.getReader(), dec = new TextDecoder();
  let buf = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (stale()) { reader.cancel().catch(() => {}); return; }
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let k;
      while ((k = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, k).trim();
        buf = buf.slice(k + 1);
        if (line) onChainLine(chain, JSON.parse(line));
      }
    }
  } catch (_) {
    if (!stale()) chainFailed(chain, "The connection dropped while planning. Please try again.");
  }
}

function onChainLine(chain, msg) {
  if (msg.type === "leg") {
    const L = msg.leg;
    L.plan.transit = L.plan.options || [];
    chain.legs[L.index] = L;
    // The first leg to show comes in first when leaving now or at a time: show it while
    // the rest are planned.
    if (L.index === chain.active && !chain.shown) return showLeg(L.index);
    return render();
  }
  if (msg.type === "error") return chainFailed(chain, msg.notice);
  if (msg.type === "done") {
    chain.pending = false; chain.previous = null;
    chain.timing = msg.timing; chain.notice = msg.notice || null; chain.complete = msg.complete;
    if (msg.search_id) state.searchId = msg.search_id;
    lastPlanned = nowS();
    if (!chain.shown) {
      const first = chain.legs.findIndex(Boolean);
      if (first >= 0) return showLeg(Math.max(first, chain.active), { announceIt: true });
    }
    render(); drawPlan(false);
    announce(chainSummary(chain) || chain.notice || "Trip planned.");
  }
}

function chainFailed(chain, notice) {
  chain.pending = false;
  if (chain.previous) {               // re-timing failed: keep the legs there were
    chain.legs.splice(chain.legs.length - chain.previous.length, chain.previous.length, ...chain.previous);
    chain.previous = null;
  }
  chain.notice = notice;
  render();
  announce(notice);
}

// Show one leg's options under the timeline (the rest of the page works on that leg as
// it does on a trip without stops: live times, the map, directions, following it).
function showLeg(i, { announceIt = false } = {}) {
  const chain = state.chain, L = chain?.legs[i];
  if (!L) return;
  chain.active = i; chain.shown = true;
  state.plan = L.plan; block.plan = L.plan;
  state.selected = L.chosen; state.view = "list"; state.note = null;
  pin(block);
  render();
  drawPlan();
  restartLive();
  loadWalks(state.plan.options?.[state.selected]);
  if (announceIt) announce(chainSummary(chain) || "Trip planned.");
}

// Another way chosen for the leg on screen: the legs after it leave from when the rider
// is ready to go on (they arrive, then spend their time at the stop).
function chainChose(i) {
  const chain = state.chain, L = chain?.legs[chain.active];
  if (!L || L.chosen === i) return;
  L.chosen = i;
  const opt = L.plan.options[i];
  track("trip_leg_changed", { search_id: state.searchId, option_index: i, detail: { leg: chain.active } });
  if (chain.active < chain.legs.length - 1 && opt) {
    planChain({ fromLeg: chain.active + 1, startAt: Math.max(nowS(), opt.arrive_at + (L.stay_min || 0) * 60) });
  }
}

function chainSummary(chain) {
  const first = chosenOf(chain.legs[0]), last = chosenOf(chain.legs[chain.legs.length - 1]);
  if (!first || !last || chain.legs.some((l) => !chosenOf(l))) return null;
  const stops = chain.points.length - 2;
  return `Leave ${dayClock(first.leave_at)}, arrive ${clock(last.arrive_at)}: ${duration(last.arrive_at - first.leave_at)} with ${plural(stops, "stop", "stops")}.`;
}

function chainHtml() {
  const chain = state.chain;
  if (!chain) return "";
  const n = chain.legs.length, rows = [];
  const first = chosenOf(chain.legs[0]), last = chosenOf(chain.legs[n - 1]);
  const all = chain.legs.every((l) => chosenOf(l));
  const head = all && !chain.pending
    ? `<strong>Leave ${esc(dayClock(first.leave_at))} · arrive ${esc(clock(last.arrive_at))}</strong><small>${esc(duration(last.arrive_at - first.leave_at))} in all, with ${plural(n - 1, "stop", "stops")}</small>`
    : `<strong>${chain.pending ? "Planning your trip…" : "Your trip"}</strong><small>${plural(n - 1, "stop", "stops")} along the way${chain.pending ? ", one leg at a time" : ""}</small>`;
  chain.points.forEach((p, i) => {
    const before = i ? chosenOf(chain.legs[i - 1]) : null, after = i < n ? chosenOf(chain.legs[i]) : null;
    let time = "", extra = "";
    if (i === 0) time = after ? `Leave ${clock(after.leave_at)}` : "";
    else if (i === n) {
      time = before ? `Arrive ${clock(before.arrive_at)}` : "";
      const t = chain.timing;
      if (before && t?.mode === "arrive") {
        const early = t.at - before.arrive_at;
        extra = early >= 0 ? `${early >= 60 ? `${mins(early)} min before` : "By"} ${clock(t.at)}`
          : `<span class="warn">${mins(-early)} min after ${clock(t.at)}</span>`;
      }
    } else {
      const stay = p.stay_min || 0;
      time = before ? `Arrive ${clock(before.arrive_at)} · stay ${stayLabel(stay)}` : `Stay ${stayLabel(stay)}`;
      if (before && after) {
        const spare = after.leave_at - (before.arrive_at + stay * 60);
        extra = spare >= 0
          ? `Leave at ${clock(after.leave_at)}${spare >= 120 ? `, ${mins(spare)} min to spare` : ""}`
          : `<span class="warn">Leave at ${clock(after.leave_at)}: that's ${mins(stay * 60 + spare)} of your ${stayLabel(stay)} here</span>`;
      }
    }
    const kind = i === 0 ? "start" : i === n ? "end" : "stop";
    rows.push(`<li class="chain-place ${kind}"><span class="cp-dot" aria-hidden="true">${kind === "stop" ? i : ""}</span>
      <div class="cp-text"><span class="cp-name">${esc(p.label || (i ? "Stop" : "My location"))}</span>
      ${time ? `<span class="cp-time">${esc(time)}</span>` : ""}${extra ? `<span class="cp-extra">${extra}</span>` : ""}</div></li>`);
    if (i === n) return;
    const L = chain.legs[i], opt = chosenOf(L);
    let what;
    if (!L) what = `<span class="cl-wait">Planning…</span>`;
    else if (!opt) what = `<span class="warn">No trips found</span>`;
    else if (opt.walk_only) what = `<span class="walk-mins">${ICONS.walk}Walk ${mins(opt.walk_s)} min</span>`;
    else what = `<span class="cl-pills">${rides(opt).map(ridePills).join(ICONS.chev) || `${ICONS.walk}`}</span><span class="cl-min">${esc(duration(opt.duration_s))}</span>`;
    const on = i === chain.active && chain.shown;
    rows.push(`<li class="chain-leg${on ? " active" : ""}"><button type="button" data-leg="${i}" aria-pressed="${on}"${L ? "" : " disabled"}
      aria-label="Leg ${i + 1} of ${n}: ${esc(p.label || "start")} to ${esc(chain.points[i + 1].label)}.${opt ? ` ${esc(rides(opt).map(linesLabel).join(" then ") || "Walk")}, ${esc(duration(opt.duration_s))}.` : ""} Show its options.">
      <span class="cl-line" aria-hidden="true"></span><span class="cl-body">${what}</span>
      <span class="cl-go">${on ? "Showing" : "Options"}</span></button></li>`);
  });
  return `<section class="chain${chain.pending ? " pending" : ""}" aria-label="Your trip with ${plural(n - 1, "stop", "stops")}">
    <div class="chain-head">${head}</div>
    <ol class="chain-list">${rows.join("")}</ol>
    ${chain.notice ? `<div class="notice">${esc(chain.notice)}</div>` : ""}
  </section>`;
}

function wireChain() {
  results?.querySelectorAll(".chain-leg button[data-leg]").forEach((b) => b.addEventListener("click", () => {
    const i = +b.dataset.leg;
    if (i === state.chain.active && state.view === "list") return;
    track("trip_leg_opened", { search_id: state.searchId, detail: { leg: i } });
    showLeg(i);
    results.querySelector(".chain-leg.active button")?.focus();
  }));
}

// The leg heading above its options: "Leg 2 of 3: Pharmacy to Lunch."
function legNote() {
  const chain = state.chain;
  if (!chain) return "";
  const i = chain.active, n = chain.legs.length, L = chain.legs[i];
  if (!L) return "";
  const from = chain.points[i].label || "your start", to = chain.points[i + 1].label;
  const ready = i > 0 ? chosenOf(chain.legs[i - 1]) : null;
  const when = ready ? `, once you're ready to go on at ${clock(ready.arrive_at + (chain.points[i].stay_min || 0) * 60)}` : "";
  return `<p class="leg-note"><strong>Leg ${i + 1} of ${n}:</strong> ${esc(from)} to ${esc(to)}${esc(when)}.</p>`;
}

// Numbered pins for the stops on the map (the start and destination have their own).
let stopPins = [];
function drawChainPins() {
  stopPins.forEach((m) => m.remove());
  stopPins = [];
  if (!map || !state.chain) return;
  state.chain.points.slice(1, -1).forEach((p, i) => {
    const el = document.createElement("div");
    el.className = "stop-pin";
    el.textContent = String(i + 1);
    el.setAttribute("aria-hidden", "true");
    stopPins.push(new maplibregl.Marker({ element: el }).setLngLat([p.lon, p.lat]).addTo(map));
  });
}

function render() {
  const plan = state.plan;
  if (!plan) {
    // A trip with stops still being planned: the timeline fills in leg by leg.
    if (state.chain && results) { results.innerHTML = chainHtml(); wireChain(); }
    return;
  }
  freshenWalk(plan);
  const checking = plan.pending?.size ? `<div class="status-line modes-status">${ICONS.bike}Checking ${[...plan.pending].map((m) => MODES[m].label.replace("My bike", "bike").replace("Drive to park & ride", "park & ride")).join(" and ")} options…</div>` : "";
  if (!plan.options?.length) {
    showNotice(plan.pending?.size ? (plan.notice || "No bus or train trips found.") : (plan.notice || "No trips found."), checking ? `<p class="modes-wait">${checking}</p>` : "");
    if (state.chain && results) { results.insertAdjacentHTML("afterbegin", chainHtml() + legNote()); wireChain(); }
    return;
  }
  updatePeek();
  if (state.view === "detail" && state.selected != null) return renderDetail(plan.options[state.selected]);
  const shown = plan.options.map((opt, i) => [opt, i]).filter(([opt]) => !departed(opt));
  const n = shown.length;
  const liveNote = plan.live_available === false && plan.timing?.mode !== "depart" ? " Live times are paused; showing the timetable." : "";
  // A later trip (nothing sooner goes straight there) says when it leaves instead.
  const heading = plan.next_trip && n ? esc(laterNote(plan, shown[0][0]))
    : esc(timingNote(plan, n) || `${plural(n, "way", "ways")} to go in the next ${span(plan.window_min)}.`);
  results.innerHTML = chainHtml() + legNote()
    + (state.note ? `<div class="notice">${esc(state.note)}</div>` : "")
    + `<div class="status-line">${heading} Tap a trip to see it on the map, and again for directions.${liveNote}</div>`
    + checking
    + saveButton()
    + shown.map(([opt, i]) => optionCard(opt, i)).join("");
  wireChain();
  $("savePlace")?.addEventListener("click", () => {
    const t = state.to;
    window.dmvAccount?.savePlace({ name: t.label, lat: t.lat, lon: t.lon, address: t.address || t.label, kind: t.kind });
  });
  results.querySelectorAll(".option").forEach((el) => el.addEventListener("click", () => {
    const i = +el.dataset.i;
    state.note = null;
    if (departed(state.plan.options[i])) { render(); return; }   // it just left
    if (state.selected === i) {
      state.view = "detail"; render();
      track("details_opened", { search_id: state.searchId, option_index: i });
    } else {
      state.selected = i;
      if (state.chain) chainChose(i);
      render(); drawPlan(); restartLive(); loadWalks(state.plan.options[i]);
      track("option_selected", { search_id: state.searchId, option_index: i });
    }
  }));
  tick();
}

// "Save this place" for a destination picked from the search (not one already saved).
function saveButton() {
  const t = state.to;
  if (state.chain || !state.accounts || !t || t.source === "saved" || t.source === "my_location") return "";
  if (state.saved.some((p) => Math.abs(p.lat - t.lat) < 0.0005 && Math.abs(p.lon - t.lon) < 0.0005)) return "";
  return `<button class="save-place" id="savePlace" type="button">${KIND.attraction.icon}Save ${esc(t.label)} to My places</button>`;
}

function countdown(opt) {
  if (opt.walk_only) return { cls: "walk", n: `${mins(opt.walk_s)}`, u: "min walk" };
  if (opt.door_to_door) return { cls: "walk", n: `${mins(opt.duration_s)}`, u: opt.mode === "bikeshare" ? "min by bikeshare" : "min by bike" };
  const m = Math.round((opt.leave_at - nowS()) / 60);
  if (m <= 0) return { cls: "now", n: "Now", u: "Leave now" };
  // Hours away (the next trip when nothing sooner goes straight there), or a trip planned
  // for later, or a later leg of a trip with stops: the time, not a count.
  const later = (state.plan?.timing && state.plan.timing.mode !== "now") || (state.chain && state.chain.active > 0);
  if (m >= 90 || (later && m > 20)) return { cls: "later", n: clock(opt.leave_at), u: `Leave ${dayWord(opt.leave_at)}`, at: true };
  return { cls: "", n: `${m}`, u: `min, leave by ${clock(opt.leave_at)}` };
}

// "No trips in the next 3 hours. The next trip leaves tomorrow at 5:12 AM." From the card's
// own leave time (the walk to the first stop is re-timed along streets here).
function laterNote(plan, opt) {
  const day = dayWord(opt.leave_at), at = `at ${clock(opt.leave_at)}`;
  const when = day === "today" ? at : `${day} ${at}`, nt = plan.next_trip;
  if (nt.less_waiting && !nt.none_sooner) return `Leaving sooner means a long wait along the way. This trip leaves ${when}.`;
  const sooner = nt.none_sooner ? `No trips in the next ${span(plan.window_min)}. ` : "";
  return `${sooner}The next trip leaves ${when}.`;
}

// "today", "tomorrow" or the weekday of a time.
function dayWord(epoch) {
  const d = new Date(epoch * 1000), today = new Date();
  const days = Math.round((new Date(d).setHours(0, 0, 0, 0) - new Date(today).setHours(0, 0, 0, 0)) / 86400000);
  return days === 0 ? "today" : days === 1 ? "tomorrow" : d.toLocaleDateString([], { weekday: "long" });
}

function span(minutes) {
  return minutes >= 120 && minutes % 60 === 0 ? `${minutes / 60} hours` : `${minutes} minutes`;
}

// The way to the first stop and from the last one, when it isn't on foot: "bike 9 min".
function accessPill(opt, end) {
  const legs = opt.legs, firstRide = legs.findIndex((l) => l.mode === "ride");
  const lastRide = legs.length - 1 - [...legs].reverse().findIndex((l) => l.mode === "ride");
  const part = end === "origin" ? legs.slice(0, firstRide) : legs.slice(lastRide + 1);
  const move = part.find((l) => LEG_MODE[l.mode]);
  if (!move) return null;
  const m = MODES[move.mode], total = Math.max(1, mins(part.reduce((t, l) => t + l.duration_s, 0)));
  return `<span class="walk-mins mode-mins" style="--c:${m.color}" aria-label="${total} minutes ${m.how}">${ICONS[m.icon]}${total} min</span>`;
}

// One line on a card saying what's different about this way of going.
function modeNote(opt) {
  const legs = opt.legs;
  if (opt.mode === "bike_park") {
    const ride = rides(opt)[0];
    return `<br><span class="mode-note">${ICONS.bike}Park your bike by ${esc(ride?.board.name || "the stop")}</span>`;
  }
  if (opt.mode === "bike_board") {
    const racks = rides(opt).some((l) => l.bike?.how === "rack"), inside = rides(opt).some((l) => l.bike?.how === "inside");
    const how = racks && inside ? "on the bus rack and on the train" : racks ? "on the bus's bike rack" : "on board";
    return `<br><span class="mode-note">${ICONS.bike}Bring your bike ${how}</span>`;
  }
  if (opt.mode === "drive_transit") {
    const d = legs.find((l) => l.mode === "drive");
    const cost = d?.to?.cost && d.to.cost.length <= 40 ? `. ${esc(d.to.cost)}` : "";   // the full price list is in the steps
    return `<br><span class="mode-note">${ICONS.car}Park at ${esc(d?.to?.name || "the lot")}${cost}</span>`;
  }
  if (opt.mode === "bikeshare_transit" || opt.mode === "bikeshare") {
    const b = legs.find((l) => l.mode === "bikeshare");
    return b ? `<br><span class="mode-note">${ICONS.dock}${b.from?.bikes != null ? `${plural(b.from.bikes, "bike", "bikes")} at ${esc(b.from.name)} now` : `Capital Bikeshare from ${esc(b.from?.name || "a station")}`}</span>` : "";
  }
  return "";
}

function walkLegs(opt) {
  // An airport shuttle ride isn't walking.
  return opt.legs.filter((l) => l.mode === "walk").map((l) => l.duration_s - (l.airport?.shuttle_s || 0));
}

const shuttleLeg = (opt) => opt.legs.find((l) => l.airport?.mode === "shuttle");

// An airport's own directions between the terminal and its rail station.
function airportStep(leg, next) {
  const a = leg.airport, m = mins(leg.duration_s);
  const toStation = Boolean(leg.to);
  const title = a.mode === "shuttle"
    ? (toStation ? `Free ${a.code} shuttle to ${a.station}, about ${m} min` : `Free ${a.code} shuttle to the terminal, about ${m} min`)
    : (toStation ? `Walk about ${m} min to ${leg.to.name}` : `Walk about ${m} min into ${a.name}`);
  const leaves = toStation && next ? ` Your ${isRail(next) ? "train" : "bus"} leaves at ${clock(next.board.expected)}.` : "";
  // By airline where that decides the way (Reagan National), in place of the airport's general words.
  if (a.exits?.length) return { cls: "walk", title, html: true, sub: a.exits.map((e) => esc(e.text)).join("<br>") + esc(leaves) };
  return { cls: "walk", title, sub: `${a.text}${leaves} (Directions from the airport's website.)` };
}

function optionCard(opt, i) {
  if (opt.walk_only) return walkCard(opt, i);
  if (opt.door_to_door) return rideCard(opt, i);
  const c = countdown(opt);
  const rs = rides(opt);
  const pills = rs.map(ridePills).join(ICONS.chev);
  const choice = rs.find((l) => l.also?.length);
  const walk = mins(opt.walk_s);
  const longWalk = walkLegs(opt).find((s) => s >= 600);
  const shuttle = shuttleLeg(opt);
  const longWait = opt.legs.find((l) => l.transfer && l.wait_s > (state.plan.short_transfer_min || 10) * 60);
  const changes = opt.transfers ? plural(opt.transfers, "change", "changes") : "No changes";
  const late = rs.find((l) => l.live && l.delay_s >= 120);
  const tag = opt.live ? `<span class="live-tag">Live</span>` : `<span class="sched-tag">Scheduled</span>`;
  return `<button class="option" type="button" data-i="${i}" aria-pressed="${i === state.selected}"
      aria-label="Option ${i + 1}: ${c.n === "Now" ? "leave now" : c.at ? `leave ${dayWord(opt.leave_at)} at ${clock(opt.leave_at)}` : `leave in ${esc(c.n)} minutes, by ${clock(opt.leave_at)}`}. ${esc(rs.map(linesLabel).join(" then "))}. Arrive ${clock(opt.arrive_at)}.">
    <div class="count ${c.cls}" data-leave="${opt.leave_at}"><span class="n">${esc(c.n)}</span><span class="u">${esc(c.u)}</span></div>
    <div class="pills">${accessPill(opt, "origin") || `<span class="walk-mins" aria-label="${walk} minutes walking">${ICONS.walk}${walk} min</span>`}${ICONS.chev}${pills}${accessPill(opt, "destination") ? ICONS.chev + accessPill(opt, "destination") : ""}</div>
    <div class="meta">Arrive <strong>${clock(opt.arrive_at)}</strong>, ${mins(opt.duration_s)} min. ${changes}. ${tag}
      ${late ? `<span class="late">${mins(late.delay_s)} min late</span>` : ""}
      ${modeNote(opt)}
      ${longWalk ? `<br><span class="walk-note">Includes a ${mins(longWalk)}-minute walk</span>` : ""}
      ${shuttle ? `<br><span class="walk-note">Includes the free ${esc(shuttle.airport.code)} shuttle</span>` : ""}
      ${longWait ? `<br><span class="wait-note">Includes a ${mins(longWait.wait_s)}-minute wait at ${esc(longWait.to.name)}</span>` : ""}
      ${opt.reports?.length ? `<br><span class="report-note">${ICONS.alert}Rider report, ${esc(ago(opt.reports[0].minutes_ago))}: ${esc(opt.reports[0].summary)}</span>` : ""}
      ${choice ? `<br><span class="also-note">Any ${esc(linesLabel(choice))} train: ${[choice.board.expected, ...choice.also.map((a) => a.board_expected)].map(clock).join(", ")}</span>` : ""}
      ${opt.fare_estimate != null ? `<br>About $${opt.fare_estimate.toFixed(2)}` : ""}</div>
  </button>`;
}

// Walking the whole way (a short trip): leave whenever, no fare.
function walkCard(opt, i) {
  const c = countdown(opt);
  const far = opt.legs[0].walk?.routed ? ` (${distance(opt.legs[0].walk.distance_m)})` : "";
  return `<button class="option walk-option" type="button" data-i="${i}" aria-pressed="${i === state.selected}"
      aria-label="Option ${i + 1}: walk ${mins(opt.walk_s)} minutes. Arrive ${clock(opt.arrive_at)}.">
    <div class="count ${c.cls}" data-leave="${opt.leave_at}"><span class="n">${esc(c.n)}</span><span class="u">${esc(c.u)}</span></div>
    <div class="pills"><span class="walk-mins">${ICONS.walk}Walk${esc(far)}</span></div>
    <div class="meta">Arrive <strong>${clock(opt.arrive_at)}</strong> ${leaveWords(opt)}. No bus or train needed.<br>Free</div>
  </button>`;
}

// Biking the whole way (a short trip): your own bike, or Capital Bikeshare between
// stations near each end. Leave whenever.
function rideCard(opt, i) {
  const c = countdown(opt);
  const m = MODES[opt.mode] || MODES.bike;
  const move = opt.legs.find((l) => LEG_MODE[l.mode]);
  const far = move?.walk?.routed ? ` (${distance(move.walk.distance_m)})` : "";
  const what = opt.mode === "bikeshare" ? "Capital Bikeshare" : "Bike";
  return `<button class="option walk-option" type="button" data-i="${i}" aria-pressed="${i === state.selected}"
      aria-label="Option ${i + 1}: ${esc(what)} ${mins(opt.duration_s)} minutes. Arrive ${clock(opt.arrive_at)}.">
    <div class="count ${c.cls}" data-leave="${opt.leave_at}"><span class="n">${esc(c.n)}</span><span class="u">${esc(c.u)}</span></div>
    <div class="pills"><span class="walk-mins mode-mins" style="--c:${m.color}">${ICONS[m.icon]}${esc(what)}${esc(far)}</span></div>
    <div class="meta">Arrive <strong>${clock(opt.arrive_at)}</strong> ${leaveWords(opt)}. No bus or train needed.${modeNote(opt)}</div>
  </button>`;
}

// "if you leave now", or for a trip at another time "if you leave at 9:40 AM".
function leaveWords(opt) {
  const timed = state.plan?.timing && state.plan.timing.mode !== "now";
  return timed ? `if you leave at ${clock(opt.leave_at)}` : "if you leave now";
}

// A walk-only or bike-only option has no departure: its times run from now.
function freshenWalk(plan) {
  if (plan?.timing && plan.timing.mode !== "now") return;   // a later trip keeps its times
  for (const o of plan?.options || []) {
    if (!anytime(o)) continue;
    const total = o.walk_only ? o.walk_s : o.legs.reduce((t, l) => t + l.duration_s, 0);
    o.leave_at = o.depart_at = nowS();
    o.arrive_at = o.leave_at + total;
    o.duration_s = total;
  }
}

// A trip's steps in order: one per leg (walk, ride, airport shuttle), then "Arrive". The
// trip card's list, the numbered pins on the map and "Follow on the map" all use these.
function tripSteps(opt) {
  const plan = state.plan;
  const steps = [];
  const legs = opt.legs;
  legs.forEach((leg, idx) => {
    if (LEG_MODE[leg.mode]) {
      steps.push(moveStep(leg, idx, legs, plan));
    } else if (leg.mode === "walk") {
      const next = legs[idx + 1];
      if (leg.airport) {
        steps.push(airportStep(leg, next));
      } else if (next && leg.to && !leg.transfer) {
        steps.push({ cls: "walk", title: walkTitle(leg, leg.to.name || "the station"), html: true,
          sub: (next.mode === "ride" ? `Your ${isRail(next) ? "train" : "bus"} leaves at <span class="time">${clock(next.board.expected)}</span>` : "") + walkDetails(leg) });
      } else if (leg.transfer) {
        const tight = leg.wait_s < 60;
        steps.push({ cls: "walk", title: leg.duration_s > 30 ? walkTitle(leg, leg.to.name) : `Change at ${leg.to.name}`, html: true,
          sub: (tight ? "A tight connection: walk straight there" : `About ${mins(leg.wait_s)} min to make the connection`) + walkDetails(leg) });
      } else {
        steps.push({ cls: "walk", title: walkTitle(leg, plan.destination.label || "your destination"), html: true, sub: walkDetails(leg).replace(/^<br>/, "") });
      }
    } else {
      const delay = leg.live && leg.delay_s ? (leg.delay_s >= 60 ? `, ${mins(leg.delay_s)} min late` : leg.delay_s <= -60 ? `, ${mins(-leg.delay_s)} min early` : ", on time") : "";
      const others = leg.also?.length
        ? `<br>Or any of these: ${leg.also.map((a) => `${esc(routeLabel({ ...a, route_type: leg.route_type }))}${a.headsign ? ` toward ${esc(a.headsign)}` : ""} at <span class="time">${clock(a.board_expected)}</span>`).join(", ")}`
        : "";
      const which = leg.also?.length ? ` (${esc(routeLabel(leg))}${leg.headsign ? ` toward ${esc(leg.headsign)}` : ""})` : "";
      steps.push({ cls: "ride", color: leg.color,
        title: leg.also?.length ? `${linesLabel(leg)} train` : `${routeLabel(leg)}${leg.headsign ? ` toward ${leg.headsign}` : ""}`,
        sub: `${esc(leg.agency_name)}. Leaves <span class="time">${clock(leg.board.expected)}</span> from ${esc(leg.board.name)}${which}${delay} ${leg.live ? '<span class="live-tag">Live</span>' : '<span class="sched-tag">Scheduled</span>'}${others}<br>Ride ${plural(leg.stops, "stop", "stops")}, get off at ${esc(leg.alight.name)} around <span class="time">${clock(leg.alight.expected)}</span>${carNote(leg, legs)}${bikeNote(leg)}`,
        html: true });
    }
    steps[steps.length - 1].leg = idx;
  });
  steps.push({ cls: "end", title: `Arrive around ${clock(opt.arrive_at)}`, sub: "", leg: null });
  return steps;
}

function renderDetail(opt) {
  const steps = tripSteps(opt);
  results.innerHTML = `<div class="detail">
    <button class="back" id="backBtn" type="button">${ICONS.back}${state.chain ? "Your trip and this leg's options" : "All options"}</button>
    ${legNote()}
    <div class="detail-head"><span class="big">${clock(opt.leave_at)}</span><span>leave, arrive ${clock(opt.arrive_at)} (${mins(opt.duration_s)} min)</span></div>
    <button class="btn primary follow-btn" id="followTrip" type="button">${ICONS.route}Follow step by step on the map</button>
    <ol class="steps">${steps.map((s, i) => `
      <li class="step ${s.cls}" style="${s.color ? `--c:${esc(s.color)}` : ""}">
        <div class="rail-col"><button class="node" type="button" data-step="${i}" aria-label="Show step ${i + 1} on the map">${s.cls === "end" ? "" : i + 1}</button>${i < steps.length - 1 ? '<span class="stem"></span>' : ""}</div>
        <div class="body"><div class="title">${esc(s.title)}</div>${s.sub ? `<div class="sub">${s.html ? s.sub : esc(s.sub)}</div>` : ""}</div>
      </li>`).join("")}</ol>
    ${opt.reports?.length ? `<section class="trip-reports" aria-label="Rider reports">
      <h3>${ICONS.alert}What other riders reported</h3>
      <ul class="recent-list">${opt.reports.map(reportItem).join("")}</ul>
      <p class="report-fine">Shared by riders on this site, not checked by any transit agency.</p>
    </section>` : ""}
    <div class="detail-actions">
      ${rides(opt).length ? '<button class="btn quiet" id="askTrip" type="button">Ask about this trip</button>' : ""}
      <button class="btn quiet" id="reportTrip" type="button">Report a problem</button>
    </div>
  </div>`;
  $("backBtn").addEventListener("click", () => { state.view = "list"; render(); });
  $("followTrip").addEventListener("click", () => startJourney(0));
  results.querySelectorAll(".step .node").forEach((b) => b.addEventListener("click", () => startJourney(+b.dataset.step)));
  $("reportTrip").addEventListener("click", () => {
    track("report_from_trip", { search_id: state.searchId, option_index: state.selected });
    window.dmvReports?.open();
  });
  $("askTrip")?.addEventListener("click", () => {
    track("ask_about_trip", { search_id: state.searchId, option_index: state.selected });
    const desc = rides(opt).map((l) => `${l.agency_name} ${linesLabel(l)} from ${l.board.name} to ${l.alight.name}`).join(", then ");
    window.dmvChat?.ask(`I'm about to take ${desc}. How do I pay, and is there anything I should know?`);
  });
  $("backBtn").focus();
}

// ------------------------------------------------------------------ live updates
function tick() {
  if (!state.plan?.options?.length || !results) return;
  if (state.view === "list" && state.plan.options.some((o, i) => departed(o)
      && results.querySelector(`.option[data-i="${i}"]`))) return render();
  results.querySelectorAll(".count[data-leave]").forEach((el) => {
    const opt = state.plan.options[+el.closest(".option")?.dataset.i];
    if (!opt) return;
    const c = countdown(opt);
    el.className = `count ${c.cls}`;
    el.querySelector(".n").textContent = c.n;
    el.querySelector(".u").textContent = c.u;
  });
}

let lastLive = 0;
async function refreshLive() {
  const opt = state.plan?.options?.[state.selected];
  if (!opt || document.hidden) return;
  // Every 30 s, and on coming back to the page, but never more than every 10 s (switching
  // apps back and forth shouldn't use up the rider's allowance).
  if (performance.now() - lastLive < 10000) return;
  lastLive = performance.now();
  const legs = rides(opt);
  if (!legs.length) return;                 // walking: nothing to update
  try {
    const r = await fetch("/api/trip/live", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rides: legs.map((l) => ({ agency: l.agency, stop_id: l.board.stop_id, trip_id: l.trip_id, scheduled: l.board.scheduled })) }),
    });
    const data = await r.json();
    let changed = false;
    for (const u of data.rides || []) {
      const leg = legs.find((l) => l.trip_id === u.trip_id);
      if (leg && u.cancelled && journey.on && !journey.cancelled.has(leg.trip_id)) {
        journey.cancelled.add(leg.trip_id); followTick();
      }
      if (!leg || u.expected == null) continue;
      const shift = u.expected - leg.board.expected;
      if (Math.abs(shift) < 30 && leg.live === u.live) continue;
      leg.board.expected += shift; leg.alight.expected += shift;
      leg.calls?.forEach((c) => { c.time += shift; });      // live trip mode follows these
      leg.live = u.live; leg.delay_s = u.delay_s; changed = true;
      if (leg === legs[0]) { opt.leave_at += shift; opt.depart_at += shift; }
      if (leg === legs[legs.length - 1]) opt.arrive_at += shift;
    }
    if (changed) { opt.live = legs.some((l) => l.live); render(); }
  } catch (_) { /* keep the last known times */ }
}

function startLive() {
  stopLive();
  liveTimer = { tick: setInterval(tick, 1000), live: setInterval(refreshLive, 30000),
    check: setInterval(checkTrip, 15000) };
}
function stopLive() {
  if (liveTimer) { clearInterval(liveTimer.tick); clearInterval(liveTimer.live); clearInterval(liveTimer.check); liveTimer = null; }
}
function restartLive() { startLive(); }
document.addEventListener("visibilitychange", () => { if (!document.hidden) { tick(); refreshLive(); checkTrip(); } });

// ------------------------------------------------------------------ keeping a trip current
// Trips on screen are checked again from the same start and destination when they go
// stale: the chosen trip has left, (almost) every option has, the rider comes back after
// a while, or, starting from "My location", the rider has moved. If the chosen trip is
// still on offer it stays chosen (only its times change); if not, the list says so.
// Nothing is re-planned while following a trip step by step: the rider may be on board.
const MOVED_M = 200, STALE_S = 5 * 60, MIN_GAP_S = 45, WHERE_EVERY_S = 60;
let lastPlanned = 0, lastWhere = 0, replanning = false;

function departed(opt) {
  return Boolean(opt) && !anytime(opt) && nowS() > (opt.depart_at ?? opt.leave_at) + 30;
}

function metersBetween(a, b) {
  const r = Math.PI / 180, x = (b.lon - a.lon) * r * Math.cos(((a.lat + b.lat) / 2) * r);
  return Math.hypot(x, (b.lat - a.lat) * r) * 6371000;
}

async function checkTrip() {
  const plan = state.plan;
  if (!plan || !block || journey.on || document.hidden || replanning) return;
  const since = nowS() - lastPlanned;
  if (since < MIN_GAP_S) return;
  if (state.chain) return checkChain(since);
  // A trip at a later time: nothing to refresh until it's close (then its live times).
  if (plan.timing && plan.timing.mode !== "now" && (plan.options?.[0]?.leave_at ?? 0) - nowS() > 45 * 60) return;
  const opts = plan.options || [];
  const chosen = opts[state.selected];
  const left = opts.filter((o) => !departed(o)).length;
  if (departed(chosen)) return replan("departed");
  if (left < opts.length && left <= 1) return replan("few_left");   // some have left
  if (since >= STALE_S) return replan("stale");
  if (!block.ends.from && plan.origin && nowS() - lastWhere >= WHERE_EVERY_S) {
    lastWhere = nowS();
    const me = await locate().catch(() => null);
    if (me && state.plan === plan && metersBetween(me, plan.origin) > MOVED_M) return replan("moved", me);
  }
}

// A trip with stops: when the first leg's chosen trip has left before the rider set off
// (leaving now), or it's gone stale, plan it again from now, keeping the stops.
function checkChain(since) {
  const chain = state.chain;
  if (chain.pending || chain.when.mode !== "now") return;
  const first = chosenOf(chain.legs[0]);
  if ((first && departed(first) && chain.active === 0) || since >= 2 * STALE_S) {
    lastPlanned = nowS();
    const was = first;
    planChain({ refresh: true }).then(() => {
      if (was && departed(was) && state.chain === chain && state.plan) {
        state.note = "Your first trip has left. Here is the trip from now.";
        render();
      }
    });
  }
}

async function replan(reason, here = null, { fromHere = false } = {}) {
  const card = block, plan = state.plan;
  if (!card || replanning) return;
  replanning = true;
  lastPlanned = nowS();
  const was = plan.options?.[state.selected];
  try {
    const from = fromHere ? here || await locate() : card.ends.from || here || await locate();
    const r = await fetch("/api/trip", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ from, to: card.ends.to, refresh: true, ...whenBody() }),
    });
    if (!r.ok) return;                                  // keep what's on screen
    const data = await r.json();
    if (card !== block || state.plan !== plan) return;  // the rider searched again meanwhile
    data.transit = data.options || [];
    const keep = was ? (data.options || []).findIndex((o) => o.id === was.id) : -1;
    // A bike, bikeshare or drive option comes back with the other modes, a moment later.
    if (was && keep < 0 && was.mode && state.modes.size) data.wantId = was.id;
    state.plan = data; card.plan = data;
    state.searchId = data.search_id || state.searchId;
    if (keep >= 0) {
      state.selected = keep;                            // same trip: new times only
    } else {
      state.selected = data.options?.length ? 0 : null;
      if (was && state.view === "detail") state.view = "list";
      if (was && departed(was)) {
        const first = rides(was)[0];
        state.note = first ? `Your ${clock(first.board.expected)} ${routeLabel(first)} has left. Here are the next ways to go.`
          : "That trip has left. Here are the next ways to go.";
      } else if (was && !anytime(was) && !data.wantId) {
        state.note = "Your trip changed with where you are now. Here are the ways to go from here.";
      }
    }
    track("trip_refreshed", { search_id: state.searchId, detail: { reason, kept: keep >= 0 } });
    render();
    drawPlan(reason === "moved");
    restartLive();
    loadWalks(state.plan.options?.[state.selected]);
    if (state.modes.size) fetchModes(data, card, [...state.modes], true);
    if (keep < 0 && !data.wantId) announce(state.note || "Trip options updated.");
  } catch (_) { /* offline or location off: keep what's on screen */ }
  finally { replanning = false; }
}

$("aboutLink").addEventListener("click", (e) => { e.preventDefault(); window.dmvChat?.about(); });

// Shareable trips: ?to=lat,lon&tolabel=...&from=lat,lon&fromlabel=...
function placeParam(params, key) {
  const v = params.get(key);
  if (!v) return null;
  const [lat, lon] = v.split(",").map(Number);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  return { lat, lon, label: params.get(`${key}label`) || `${lat.toFixed(4)}, ${lon.toFixed(4)}`, source: "link" };
}

function syncUrl() {
  $("whereForm").classList.toggle("planned", Boolean(state.to));   // app.css: phones swap rows
  const p = new URLSearchParams();
  // Saved places (a hotel, a home) never go into the address bar or shared links.
  if (state.to?.source === "saved" || state.from?.source === "saved" || activeStops().some((st) => st.place.source === "saved")) {
    history.replaceState(null, "", location.pathname);
    return;
  }
  if (state.to) { p.set("to", `${state.to.lat.toFixed(5)},${state.to.lon.toFixed(5)}`); p.set("tolabel", state.to.label); }
  if (state.from) { p.set("from", `${state.from.lat.toFixed(5)},${state.from.lon.toFixed(5)}`); p.set("fromlabel", state.from.label); }
  // Stops along the way (s1, s2, s3, with the time there) and when to travel.
  if (state.to) activeStops().forEach((st, i) => {
    p.set(`s${i + 1}`, `${st.place.lat.toFixed(5)},${st.place.lon.toFixed(5)}`);
    p.set(`s${i + 1}label`, st.place.label);
    p.set(`s${i + 1}stay`, String(st.stay));
  });
  if (state.to && state.when.mode !== "now" && state.when.at) p.set(state.when.mode, String(Math.round(state.when.at)));
  history.replaceState(null, "", p.toString() ? `?${p}` : location.pathname);
}

const startParams = new URLSearchParams(location.search);
state.from = placeParam(startParams, "from");
state.to = placeParam(startParams, "to");
if (state.from) fromInput.value = state.from.label;
if (state.to) toInput.value = state.to.label;
for (let i = 1; i <= MAX_STOPS; i++) {
  const place = placeParam(startParams, `s${i}`);
  if (place) state.stops.push({ place, stay: Math.max(0, Math.min(720, parseInt(startParams.get(`s${i}stay`), 10) || 30)), text: place.label });
}
if (state.stops.length) renderStops();
for (const mode of ["depart", "arrive"]) {
  const at = Number(startParams.get(mode));
  // A link to a time that has passed plans the trip from now.
  if (at && at > nowS() + 60) setWhen({ mode, at });
}

// A visit: where it came from (the other site's name only) and the screen size.
let referrer = "";
try { const r = document.referrer && new URL(document.referrer); referrer = r && r.host !== location.host ? r.host : ""; } catch (_) {}
const installed = matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
track("page_view", { detail: { referrer, trip_link: Boolean(state.to), app: installed, screen: innerWidth < 720 ? "phone" : innerWidth < 1100 ? "tablet" : "large" } });

// ------------------------------------------------------------------ install as an app
// The service worker makes the site installable and gives it an offline page (sw.js).
if ("serviceWorker" in navigator) {
  addEventListener("load", () => navigator.serviceWorker.register("/sw.js").catch(() => {}));
}
// Browsers that offer installing (Chrome, Edge) show "Install the app" in the fine print.
let installPrompt = null;
addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  installPrompt = e;
  $("installWrap").hidden = false;
});
$("installLink").addEventListener("click", async (e) => {
  e.preventDefault();
  if (!installPrompt) return;
  track("app_install_clicked");
  installPrompt.prompt();
  await installPrompt.userChoice.catch(() => null);
  installPrompt = null;
  $("installWrap").hidden = true;
});
addEventListener("appinstalled", () => { $("installWrap").hidden = true; track("app_installed"); });

initMap();
if (state.to) planTrip(); else if (!isPhone()) toInput.focus();

// ------------------------------------------------------------------ follow on the map
// A trip one step at a time: the step card at the bottom (Back / Next), the map zoomed to
// that part of the journey with the rest faded, numbered pins matching the trip card, and
// the rider's own position when they've already shared it.
const TRIP_LINES = ["trip-casing", "trip-ride", "trip-walk", "trip-shuttle-casing", "trip-shuttle",
  "trip-bike-casing", "trip-bike", "trip-bikeshare-casing", "trip-bikeshare", "trip-drive-casing", "trip-drive"];

function stepColor(s) {
  if (s.cls === "ride") return s.color || "#2b6f77";
  return s.cls === "end" ? "#DE6A3A" : "#4A5651";
}

function drawStepPins(opt, feats) {
  stepPins.forEach((m) => m.remove()); stepPins = [];
  if (!opt) return;
  tripSteps(opt).forEach((s, i) => {
    if (s.leg == null) return;                        // "Arrive": the destination pin
    const f = feats.find((x) => x.properties.step === s.leg);
    if (!f) return;
    const el = document.createElement("button");
    el.type = "button";
    el.className = "step-pin";
    el.style.setProperty("--c", stepColor(s));
    el.style.color = textOn(stepColor(s));
    el.textContent = String(i + 1);
    el.dataset.step = String(i);
    el.setAttribute("aria-label", `Step ${i + 1}: ${s.title}`);
    el.addEventListener("click", (e) => { e.stopPropagation(); startJourney(i); });
    // A ride starts at its stop; a walk where its path starts.
    const leg = opt.legs[s.leg];
    const at = leg.mode === "ride" ? pt(leg.board) : f.geometry.coordinates[0];
    stepPins.push(new maplibregl.Marker({ element: el, anchor: "bottom-left", offset: [2, -2] })
      .setLngLat(at).addTo(map));
  });
  // Which station door: a tag where the walk meets the station ("Entrance B"), shown
  // while following that step.
  opt.legs.forEach((leg, legIdx) => {
    const w = leg.walk, path = w?.routed ? w.path : null;
    if (!path?.length) return;
    for (const [name, at] of [[w.entrance, path[path.length - 1]], [w.exit, path[0]]]) {
      if (!name) continue;
      const tag = document.createElement("div");
      tag.className = "door-tag";
      tag.dataset.leg = String(legIdx);
      tag.textContent = doorName(name);
      tag.title = name;
      stepPins.push(new maplibregl.Marker({ element: tag, anchor: "top", offset: [0, 6] }).setLngLat(at).addTo(map));
    }
  });
  markCurrentPin();
}

// "Entrance B - 9st & G St, Gallery Place" -> "Entrance B"; "Dupont Circle - Connecticut
// Ave. & Q St. NW" -> "Connecticut Ave. & Q St. NW".
function doorName(name) {
  const m = name.match(/^(Entrance [A-Z0-9]+)\b/i);
  if (m) return m[1];
  const parts = name.split(" - ");
  return (parts.length > 1 ? parts.slice(1).join(" - ") : name).replace(/\s*\(Elevator\)/i, "").slice(0, 40);
}

function markCurrentPin() {
  const leg = journey.on ? journey.steps[journey.i]?.leg : undefined;
  for (const m of stepPins) {
    const el = m.getElement();
    if (el.dataset.step) el.classList.toggle("current", journey.on && +el.dataset.step === journey.i);
    if (el.dataset.leg) el.classList.toggle("show", leg != null && +el.dataset.leg === leg);
  }
}

function emphasize(leg) {
  if (!map?.getLayer("trip-ride")) return;
  const opacity = leg === undefined ? 1 : ["case", ["==", ["get", "step"], leg], 1, 0.28];
  for (const id of TRIP_LINES) map.setPaintProperty(id, "line-opacity", id.endsWith("casing") ? (leg === undefined ? 1 : ["case", ["==", ["get", "step"], leg], 1, 0]) : opacity);
}

function startJourney(i = 0) {
  const opt = state.plan?.options?.[state.selected];
  if (!opt || !map) return;
  journey.on = true; journey.opt = opt;
  journey.steps = tripSteps(opt); journey.feats = optionFeatures(opt).feats;
  journey.tracker = createTracker(opt.legs, state.plan.destination);
  journey.seen = new Set(); journey.hold = i ? i : null; journey.free = Boolean(i);
  journey.said = ""; journey.answered = new Map(); journey.cancelled = new Set();
  $("journey").hidden = false;
  document.body.classList.add("following");
  setMin(true, { focus: false });                    // the step card takes the panel's place
  watchMe();
  keepAwake();
  journey.timer = setInterval(followTick, 5000);
  track("journey_started", { search_id: state.searchId, option_index: state.selected, detail: { step: i } });
  showStep(i);
  followTick();
  $("journeyNext").focus({ preventScroll: true });
}

function refreshJourney() {
  journey.steps = tripSteps(journey.opt); journey.feats = optionFeatures(journey.opt).feats;
  showStep(journey.i, { fit: false });
}

function showStep(i, { fit = true, auto = false } = {}) {
  const steps = journey.steps;
  i = Math.max(0, Math.min(i, steps.length - 1));
  journey.i = i;
  const s = steps[i], last = i === steps.length - 1;
  $("journeyCount").textContent = `Step ${i + 1} of ${steps.length}`;
  const sub = s.sub ? (s.html ? s.sub : esc(s.sub)).replace(/^<br>/, "").replace('<details class="walk-turns">', '<details class="walk-turns" open>') : "";
  $("journeyBody").innerHTML = `<div class="jn-row">
      <span class="jn-num" style="--c:${esc(stepColor(s))};color:${textOn(stepColor(s))}">${last ? ICONS.flag : i + 1}</span>
      <div><h2 class="jn-title" id="journeyTitle">${esc(s.title)}</h2>${sub ? `<div class="jn-sub">${sub}</div>` : ""}</div>
    </div>`;
  $("journeyPrev").disabled = i === 0;
  $("journeyNext").firstChild.textContent = last ? "Done " : "Next ";
  emphasize(s.leg ?? journey.opt.legs.length - 1);   // arriving: the last walk
  markCurrentPin();
  if (!fit) return;
  sizeSheet();                                        // the card's new height, before zooming
  const coords = journey.feats.filter((f) => f.properties.step === s.leg).flatMap((f) => f.geometry.coordinates);
  if (s.leg == null) {                                // arriving: the end of the last walk
    const d = state.plan.destination;
    map.easeTo({ center: [d.lon, d.lat], zoom: Math.max(map.getZoom(), 16), duration: reduceMotion ? 0 : 700 });
  } else if (coords.length) {
    const b = new maplibregl.LngLatBounds(coords[0], coords[0]);
    coords.forEach((c) => b.extend(c));
    map.fitBounds(b, { duration: reduceMotion ? 0 : 700, maxZoom: 17 });
  }
  if (i) track("journey_step", { search_id: state.searchId, detail: { step: i, auto } });
}

function endJourney({ restore = true } = {}) {
  if (!journey.on) return;
  journey.on = false;
  $("journey").hidden = true;
  document.body.classList.remove("following");
  emphasize(undefined);
  markCurrentPin();
  stopWatch();
  clearInterval(journey.timer); journey.timer = null;
  journey.wake?.release().catch(() => {}); journey.wake = null;
  journey.tracker = null; journey.lastFix = null;
  $("followMe").hidden = true;
  track("journey_done", { search_id: state.searchId, detail: { step: journey.i } });
  if (restore) {
    state.view = "detail";
    setMin(false);
    render();
  } else {
    sizeSheet();
  }
}

// The rider's own Back and Next: that step stays on screen until the trip has moved past
// it. Back also tells the tracker to start that step again.
function stepTo(i) {
  i = Math.max(0, Math.min(i, journey.steps.length - 1));
  if (i < journey.i && journey.steps[i].leg != null) journey.tracker?.reset(journey.steps[i].leg);
  journey.hold = i; journey.free = true;
  showStep(i);
  followTick();
}
$("journeyPrev").addEventListener("click", () => stepTo(journey.i - 1));
$("journeyNext").addEventListener("click", () => (journey.i >= journey.steps.length - 1 ? endJourney() : stepTo(journey.i + 1)));
$("journeyClose").addEventListener("click", () => endJourney());
document.addEventListener("keydown", (e) => {
  if (!journey.on || e.target.closest("input, textarea")) return;
  if (e.key === "Escape") endJourney();
  else if (e.key === "ArrowRight") stepTo(journey.i + 1);
  else if (e.key === "ArrowLeft") stepTo(journey.i - 1);
});

// ------------------------------------------------------------------ live trip mode
// While following, the rider's position (it never leaves the phone) and the clock move the
// card along the trip (tripfollow.js), with one line saying the next move. The phone buzzes
// the stop before getting off and at it (tripbuzz.js). If it isn't clear the rider made a
// ride, it asks; it never plans a new trip until they say No or tap Find a new trip.
const WALK_MPS = 1.25;

// Follows the position straight away: no permission check first (in the Android app the
// check says "prompt" even when location is on), so the phone asks if it needs to.
function watchMe() {
  if (!navigator.geolocation || journey.watch != null) return;
  journey.watch = navigator.geolocation.watchPosition((pos) => {
    if (!journey.on) return;
    const c = pos.coords;
    journey.lastFix = { lat: c.latitude, lon: c.longitude, accuracy: c.accuracy,
      t: Math.min(pos.timestamp || Date.now(), Date.now()) / 1000 };
    if (!journey.me) {
      const el = document.createElement("div"); el.className = "you-dot";
      el.setAttribute("aria-label", "You are here");
      journey.me = new maplibregl.Marker({ element: el });
    }
    journey.me.setLngLat([c.longitude, c.latitude]).addTo(map);
    if (!journey.free) followCamera();
    followTick();
  }, () => {}, { enableHighAccuracy: true, maximumAge: 5000, timeout: 20000 });
}

function followCamera() {
  const f = journey.lastFix;
  if (!f || !map) return;
  map.easeTo({ center: [f.lon, f.lat], zoom: Math.max(map.getZoom(), 15.5), duration: reduceMotion ? 0 : 600 });
}

// The screen stays on while following (the rider has the phone in hand).
async function keepAwake() {
  if (!journey.on || document.hidden || journey.wake || !navigator.wakeLock) return;
  try {
    journey.wake = await navigator.wakeLock.request("screen");
    journey.wake.addEventListener("release", () => { journey.wake = null; });
    if (!journey.on) journey.wake.release().catch(() => {});
  } catch (_) { /* battery saver, or not allowed: the screen may dim */ }
}
document.addEventListener("visibilitychange", () => {
  if (journey.on && !document.hidden) { keepAwake(); followTick(); }
});

// The ride the rider is on or walking to.
function rideAt(legIdx) {
  const legs = journey.opt.legs;
  if (legs[legIdx]?.mode === "ride") return legIdx;
  return legs.findIndex((l, i) => i > legIdx && l.mode === "ride");
}
const vehicle = (leg) => (isRail(leg) ? "train" : leg.route_type === "ferry" ? "ferry" : "bus");
const inMin = (s) => (s < 60 ? "now" : `in ${Math.max(1, Math.round(s / 60))} min`);

function liveLine(p) {
  const legs = journey.opt.legs;
  const r = rideAt(p.leg), ride = r >= 0 ? legs[r] : null;
  switch (p.phase) {
    case "arrived": return "You've arrived.";
    case "walking": {
      const walk = p.metersLeft != null ? `${Math.max(1, Math.round(p.metersLeft / WALK_MPS / 60))} min walk.` : "";
      const leaves = ride && p.secondsLeft != null && p.secondsLeft >= 0
        ? `The ${routeLabel(ride)} leaves ${inMin(p.secondsLeft)}.` : "";
      return [walk, leaves].filter(Boolean).join(" ");
    }
    case "waiting": return p.secondsLeft < 60 ? "Leaves now." : `Arrives in ${Math.max(1, Math.round(p.secondsLeft / 60))} min.`;
    case "riding": return `${p.stopsLeft === 1 ? "1 stop" : `${p.stopsLeft} stops`} to go. Next: ${p.nextStop.name}.`;
    case "approaching": return `Get off at the next stop: ${p.nextStop.name}.`;
    case "alighting": {
      const next = legs.findIndex((l, i) => i > p.leg && l.mode === "ride");
      return next < 0 ? "Get off here." : `Get off here. Then the ${routeLabel(legs[next])} at ${clock(legs[next].board.expected)}.`;
    }
  }
  return "";
}

// Runs on each position fix and every 5 s.
function followTick() {
  if (!journey.on || !journey.tracker) return;
  const p = journey.tracker.update({ fix: journey.lastFix, now: nowS() });
  const target = p.phase === "arrived" ? journey.steps.length - 1
    : Math.max(0, journey.steps.findIndex((s) => s.leg === p.leg));
  if (journey.hold != null && target > journey.hold) { journey.hold = null; journey.free = false; }
  if (journey.hold == null && target !== journey.i) {
    showStep(target, { fit: !journey.lastFix, auto: true });
    if (journey.lastFix && !journey.free) followCamera();
  }
  const line = liveLine(p);
  const live = $("journeyLive");
  live.hidden = !line;
  if (live.textContent !== line) live.textContent = line;
  if (["approaching", "alighting", "arrived"].includes(p.phase) && journey.said !== `${p.leg}:${p.phase}`) {
    journey.said = `${p.leg}:${p.phase}`;
    announce(line);
  }
  askOrOffer(p);
  const buzz = buzzFor(p, journey.seen);
  if (buzz) navigator.vibrate?.(buzz);
  $("followMe").hidden = !(journey.free && journey.lastFix);
}

// "Did you make the train?" when it isn't clear; "Find a new trip" once it's clear they
// didn't (they said No, GPS shows it, or the ride is cancelled).
function askOrOffer(p) {
  const legs = journey.opt.legs, r = rideAt(p.leg), ride = r >= 0 ? legs[r] : null;
  const answer = journey.answered.get(r);
  let ask = false, offer = "";
  if (ride && p.boarding !== "boarded") {
    if (journey.cancelled.has(ride.trip_id)) offer = `The ${routeLabel(ride)} is cancelled.`;
    else if (answer === "no") offer = "Let's find the next way to go from here.";
    else if (p.boarding === "missed") offer = `You missed the ${routeLabel(ride)}.`;
    else if (p.boarding === "unsure") ask = true;
  }
  const askBox = $("journeyAsk");
  if (ask) $("journeyAskQ").textContent = `Did you make the ${vehicle(ride)}?`;
  if (askBox.hidden === ask) { askBox.hidden = !ask; askBox.dataset.leg = String(r); sizeSheet(); }
  $("journeyNewText").textContent = offer;
  const newBox = $("journeyNewBox");
  if (newBox.hidden === Boolean(offer)) { newBox.hidden = !offer; sizeSheet(); }
}

$("journeyYes").addEventListener("click", () => {
  const r = +$("journeyAsk").dataset.leg;
  journey.answered.set(r, "yes");
  journey.tracker?.confirmBoarded(r);
  track("journey_boarded", { search_id: state.searchId, detail: { answer: "yes" } });
  followTick();
});
$("journeyNo").addEventListener("click", () => {
  journey.answered.set(+$("journeyAsk").dataset.leg, "no");
  track("journey_boarded", { search_id: state.searchId, detail: { answer: "no" } });
  followTick();
  $("journeyNew").focus();
});
// A trip with stops goes back to this part's other ways to go; a single trip is planned
// again from where the rider is now.
$("journeyNew").addEventListener("click", () => {
  const f = journey.lastFix;
  const here = f ? { lat: f.lat, lon: f.lon, label: "My location", source: "my_location" } : null;
  track("journey_new_trip", { search_id: state.searchId });
  endJourney();
  if (state.chain) { state.view = "list"; render(); return; }
  replan("missed", here, { fromHere: true });
});
$("followMe").addEventListener("click", () => {
  journey.free = false; journey.hold = null;
  $("followMe").hidden = true;
  followCamera();
  followTick();
});
function stopWatch() {
  if (journey.watch != null) navigator.geolocation.clearWatch(journey.watch);
  journey.watch = null;
  journey.me?.remove(); journey.me = null;
}

// ------------------------------------------------------------------ phone menu
// On phones one labeled Menu holds what the top bar's icons do on larger screens.
const menuBtn = $("menuBtn"), menuList = $("menuList");
function setMenu(open) {
  menuList.hidden = !open;
  menuBtn.setAttribute("aria-expanded", String(open));
  if (!open) return;
  setSt3d(false);
  track("menu_opened");
  for (const b of menuList.querySelectorAll("button[data-for]")) {
    const target = $(b.dataset.for);
    b.hidden = !target || Boolean(target.closest("[hidden]"));
  }
  const account = menuList.querySelector('[data-for="accountBtn"] span');
  if (account) account.textContent = $("accountBtnText")?.textContent || "Sign in";
  const explore = menuList.querySelector('[data-for="exploreBtn"] span');
  if (explore) explore.textContent = $("exploreBtn").getAttribute("aria-pressed") === "true" ? "Close Explore" : "Explore every stop and route";
  menuList.querySelector("button:not([hidden])")?.focus();
}
menuBtn.addEventListener("click", (e) => { e.stopPropagation(); setMenu(menuList.hidden); });
menuList.addEventListener("click", (e) => {
  const b = e.target.closest("button[data-for]");
  if (!b) return;
  setMenu(false);
  $(b.dataset.for)?.click();
});
document.addEventListener("click", (e) => {
  if (!menuList.hidden && !menuList.contains(e.target) && !menuBtn.contains(e.target)) setMenu(false);
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !menuList.hidden) { setMenu(false); menuBtn.focus(); }
});

// ------------------------------------------------------------------ stations in 3D
// Left of Menu: a list of the stations with 3D models. Picking one shows it under the
// street (station3d.js, as Explore's station popups do), with "Look around inside". On a
// phone the sheet folds to its bar first so the station isn't behind it.
const st3dBtn = $("st3dBtn"), st3dList = $("st3dList");
function setSt3d(open) {
  st3dList.hidden = !open;
  st3dBtn.setAttribute("aria-expanded", String(open));
  if (!open) return;
  setMenu(false);
  track("stations3d_menu_opened");
  // Under the button, kept on screen.
  const r = st3dBtn.getBoundingClientRect(), w = st3dList.offsetWidth;
  st3dList.style.top = `${Math.round(r.bottom + 6)}px`;
  st3dList.style.right = "auto";
  st3dList.style.left = `${Math.round(Math.max(10, Math.min(r.right - w, innerWidth - w - 10)))}px`;
  st3dList.querySelector("button")?.focus();
}
st3dBtn.addEventListener("click", (e) => { e.stopPropagation(); setSt3d(st3dList.hidden); });
st3dList.addEventListener("click", (e) => {
  const b = e.target.closest("button[data-code]");
  if (!b) return;
  setSt3d(false);
  track("station3d_opened", { detail: { code: b.dataset.code, from: "topbar" } });
  if (isPhone()) setMin(true, { focus: false });
  window.dmvStation3d?.open({ end: "explore", at: { code: b.dataset.code } });
});
document.addEventListener("click", (e) => {
  if (!st3dList.hidden && !st3dList.contains(e.target) && !st3dBtn.contains(e.target)) setSt3d(false);
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !st3dList.hidden) { setSt3d(false); st3dBtn.focus(); }
});
