// 3D view (prototype): buildings rise from the basemap's own footprints, the map tilts,
// and rotating and tilting by hand are allowed while it's on. A "3D" button sits above
// the zoom buttons; off again, the map is flat and north-up as before.
//
// Heights come from the basemap (OpenStreetMap). Where a building has none, it gets a
// low default and a paler color, so the ones drawn at their real height stand out.
// The Washington Monument is drawn as itself (a tapering shaft with its pointed cap),
// and tapping it circles the camera around it.

import * as ML from "/static/map/vendor/maplibre-gl.mjs";

const maplibregl = ML.default || ML;
const DEFAULT_HEIGHT = 8;      // meters, for buildings without a recorded height
const MIN_ZOOM = 13;           // buildings only when zoomed in this far
const TILT = 55, TURN = -17;   // the view when 3D comes on
const MAX_TILT = 65;           // steeper views load far more of the distance
// 3D only from full-detail tiles: the basemap leaves most small buildings out of its
// less-detailed ones (used farther off in a tilted view), which made the city look
// half-built. Farther off, buildings stay flat footprints, faded by the haze.
const DETAIL_ZOOM = 14;
const POI_ZOOM_3D = 17;        // place icons only this close while in 3D (less clutter)
const reduceMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

// ---- the Washington Monument --------------------------------------------------------
// 16.8 m square at the base, 10.5 m at 152.4 m (500 ft), then the pyramidion to 169.3 m.
// The marble changes shade about 46 m up, where building stopped for over 20 years.
const MONUMENT = { lon: -77.035237, lat: 38.889483 };
const SHAFT_TOP = 152.4, CAP_TOP = 169.3, BASE_W = 16.8, TOP_W = 10.5, SHADE_AT = 46;

function square(cx, cy, widthM) {
  const h = widthM / 2;
  const dLat = h / 111320, dLon = h / (111320 * Math.cos(cy * Math.PI / 180));
  return [[[cx - dLon, cy - dLat], [cx + dLon, cy - dLat], [cx + dLon, cy + dLat],
    [cx - dLon, cy + dLat], [cx - dLon, cy - dLat]]];
}

function monumentSlices() {
  const out = [];
  const add = (base, top, width, part) => out.push({ type: "Feature",
    properties: { base, top, part },
    geometry: { type: "Polygon", coordinates: square(MONUMENT.lon, MONUMENT.lat, width) } });
  const shaft = 30;                                   // the shaft, gently tapering
  for (let i = 0; i < shaft; i++) {
    const b = SHAFT_TOP * i / shaft, t = SHAFT_TOP * (i + 1) / shaft;
    const w = BASE_W + (TOP_W - BASE_W) * ((b + t) / 2) / SHAFT_TOP;
    add(b, t, w, t <= SHADE_AT ? "lower" : "upper");
  }
  const cap = 36;                                     // the pyramidion, to a point
  for (let i = 0; i < cap; i++) {
    const b = SHAFT_TOP + (CAP_TOP - SHAFT_TOP) * i / cap;
    const t = SHAFT_TOP + (CAP_TOP - SHAFT_TOP) * (i + 1) / cap;
    add(b, t, Math.max(0.25, TOP_W * (1 - (i + 0.5) / cap)), "cap");
  }
  return { type: "FeatureCollection", features: out };
}

// ---- the Capitol dome ------------------------------------------------------------------
// OpenStreetMap has the Capitol's drum tiers, lantern and Statue of Freedom, but its dome
// is a straight-sided drum (13.4 m radius, 51.8–67.3 m). It's drawn rounded instead,
// same center, width and height, curving in to meet the lantern's base (5.3 m radius).
const DOME = { lon: -77.009074, lat: 38.8898, base: 51.8, top: 67.3, radius: 13.4,
  lantern: 5.3 };

function circle(cx, cy, radiusM, sides = 48) {
  const dLat = radiusM / 111320, dLon = radiusM / (111320 * Math.cos(cy * Math.PI / 180));
  const ring = [];
  for (let i = 0; i <= sides; i++) {
    const a = (2 * Math.PI * i) / sides;
    ring.push([cx + dLon * Math.cos(a), cy + dLat * Math.sin(a)]);
  }
  return [ring];
}

function domeSlices() {
  const out = [], n = 40, rise = DOME.top - DOME.base;
  for (let i = 0; i < n; i++) {
    const b = DOME.base + (rise * i) / n, t = DOME.base + (rise * (i + 1)) / n;
    const z = ((b + t) / 2 - DOME.base) / rise;            // 0 at the base, 1 at the top
    const r = Math.max(DOME.lantern, DOME.radius * Math.sqrt(1 - z * z));
    out.push({ type: "Feature", properties: { base: b, top: t },
      geometry: { type: "Polygon", coordinates: circle(DOME.lon, DOME.lat, r) } });
  }
  return { type: "FeatureCollection", features: out };
}

// ---- Dulles: the Saarinen terminal's roof -------------------------------------------------
// OpenStreetMap has the roof's footprint (no height). The roof hangs in a curve between
// two rows of piers, 65 ft (19.8 m) on the landside (south) and 40 ft (12.2 m) on the
// airside (north). The dip between them isn't published: SAG is an estimate.
const SAARINEN = {
  south: [[-77.44555324, 38.95244859], [-77.45006204, 38.95248405]],   // landside edge
  north: [[-77.44554520, 38.95303472], [-77.45005399, 38.95307226]],   // airside edge
  landside: 19.8, airside: 12.2, SAG: 4,
};
const SAARINEN_CENTER = [-77.4478, 38.95276];

function saarinenSlices() {
  const { south, north, landside, airside, SAG } = SAARINEN;
  const mix = (a, b, u) => [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u];
  const out = [], n = 32;
  for (let i = 0; i < n; i++) {
    const u0 = i / n, u1 = (i + 1) / n, u = (u0 + u1) / 2;     // 0 landside .. 1 airside
    const top = landside + (airside - landside) * u - SAG * 4 * u * (1 - u);
    const ring = [mix(south[0], north[0], u0), mix(south[1], north[1], u0),
      mix(south[1], north[1], u1), mix(south[0], north[0], u1), mix(south[0], north[0], u0)];
    out.push({ type: "Feature", properties: { base: 0, top },
      geometry: { type: "Polygon", coordinates: [ring] } });
  }
  return { type: "FeatureCollection", features: out };
}

function whenMap(go, tries = 0) {
  const map = window.dmvMap;
  if (!map) {
    if (tries < 200) setTimeout(() => whenMap(go, tries + 1), 100);
    return;
  }
  if (map.isStyleLoaded()) go(map); else map.once("load", () => go(map));
}

whenMap((map) => {
  const style = map.getStyle();
  const flat = style.layers.filter((l) => l["source-layer"] === "buildings");
  if (!map.getSource("protomaps") || !flat.length) return;   // no basemap: no 3D
  const pois = style.layers.filter((l) => l["source-layer"] === "pois");
  const poiZooms = new Map(pois.map((l) => [l.id, [l.minzoom ?? 0, l.maxzoom ?? 24]]));
  let on = false;

  // Beneath the basemap's labels, so street and place names stay readable.
  const firstLabel = style.layers.find((l) => l.type === "symbol")?.id;
  const height = ["coalesce", ["get", "height"], DEFAULT_HEIGHT];
  const rise = (h) => ["interpolate", ["linear"], ["zoom"], MIN_ZOOM, 0, MIN_ZOOM + 1, h];
  map.addLayer({
    id: "buildings-3d", type: "fill-extrusion", source: "protomaps",
    "source-layer": "buildings", minzoom: MIN_ZOOM,
    // The Monument and the Capitol's dome are drawn below as their real shapes: here,
    // the Monument's box and the dome's straight-sided drum are left out.
    filter: ["all",
      [">=", ["zoom"], DETAIL_ZOOM],
      ["!", ["all", [">", ["coalesce", ["get", "height"], 0], 160],
        ["<", ["coalesce", ["get", "height"], 0], 180]]],
      ["!", ["all", ["==", ["get", "kind"], "building_part"],
        ["==", ["get", "min_height"], DOME.base], ["==", ["get", "height"], DOME.top]]]],
    layout: { visibility: "none" },
    paint: {
      // An outline that has detailed pieces inside it (the Capitol's wings and dome
      // tiers) lies flat, so the pieces show instead of one big box around them.
      "fill-extrusion-height": rise(["case",
        ["boolean", ["feature-state", "has_parts"], false], 0, height]),
      "fill-extrusion-base": ["case", ["boolean", ["feature-state", "has_parts"], false], 0,
        ["coalesce", ["get", "min_height"], 0]],
      // Landmarks mapped in detailed pieces (the Capitol, cathedrals) in marble white;
      // other known heights in the site's greens, darker the taller; unknown ones pale.
      "fill-extrusion-color": ["case",
        ["==", ["get", "kind"], "building_part"], "#F5F2EA",
        ["has", "height"],
        ["interpolate", ["linear"], ["get", "height"],
          5, "#D3DFCF", 20, "#AFC8B9", 60, "#79A395", 150, "#46776E"],
        "#E6EAE2"],
      "fill-extrusion-opacity": 0.92,
      "fill-extrusion-vertical-gradient": true,
    },
  }, firstLabel);

  map.addSource("monument", { type: "geojson", data: monumentSlices() });
  map.addLayer({
    id: "monument-3d", type: "fill-extrusion", source: "monument", minzoom: MIN_ZOOM,
    layout: { visibility: "none" },
    paint: {
      "fill-extrusion-base": rise(["get", "base"]),
      "fill-extrusion-height": rise(["get", "top"]),
      "fill-extrusion-color": ["match", ["get", "part"],
        "lower", "#FFFDF9", "upper", "#F3EFE8", "#FBF9F4"],
      "fill-extrusion-opacity": 1,
      "fill-extrusion-vertical-gradient": false,
    },
  }, firstLabel);

  map.addSource("capitol-dome", { type: "geojson", data: domeSlices() });
  map.addLayer({
    id: "capitol-dome-3d", type: "fill-extrusion", source: "capitol-dome", minzoom: MIN_ZOOM,
    layout: { visibility: "none" },
    paint: {
      "fill-extrusion-base": rise(["get", "base"]),
      "fill-extrusion-height": rise(["get", "top"]),
      "fill-extrusion-color": "#F5F2EA",
      "fill-extrusion-opacity": 1,
      "fill-extrusion-vertical-gradient": false,
    },
  }, firstLabel);

  map.addSource("saarinen", { type: "geojson", data: saarinenSlices() });
  map.addLayer({
    id: "saarinen-3d", type: "fill-extrusion", source: "saarinen", minzoom: MIN_ZOOM,
    layout: { visibility: "none" },
    paint: {
      "fill-extrusion-base": 0,
      "fill-extrusion-height": rise(["get", "top"]),
      "fill-extrusion-color": "#ECEAE4",
      "fill-extrusion-opacity": 1,
      "fill-extrusion-vertical-gradient": true,
    },
  }, firstLabel);

  // ---- outlines with detailed pieces -------------------------------------------------
  // OpenStreetMap maps some landmarks twice: an outline for the whole building and its
  // pieces (each with its own height). The tiles don't say which outline owns which
  // pieces, so for the buildings loaded so far, an outline that has a piece inside it
  // is marked and drawn flat. Each piece is looked at once.
  const flattened = new Set(), checkedParts = new Set();
  function ringsOf(g) {
    return g.type === "Polygon" ? [g.coordinates[0]]
      : g.type === "MultiPolygon" ? g.coordinates.map((p) => p[0]) : [];
  }
  function inside([x, y], ring) {
    let c = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i], [xj, yj] = ring[j];
      if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
    }
    return c;
  }
  function flattenOutlinesWithParts() {
    if (!on) return;
    const all = map.querySourceFeatures("protomaps", { sourceLayer: "buildings" });
    const parts = all.filter((f) => f.properties.kind === "building_part" && f.id != null
      && !checkedParts.has(f.id));
    if (!parts.length) return;
    const outlines = all.filter((f) => f.properties.kind !== "building_part" && f.id != null
      && !flattened.has(f.id)).map((f) => {
      const rings = ringsOf(f.geometry);
      const xs = rings.flat().map((p) => p[0]), ys = rings.flat().map((p) => p[1]);
      return { f, rings, box: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] };
    });
    for (const part of parts) {
      checkedParts.add(part.id);
      const ring = ringsOf(part.geometry)[0];
      if (!ring?.length) continue;
      const pt = [ring.reduce((s, p) => s + p[0], 0) / ring.length,
        ring.reduce((s, p) => s + p[1], 0) / ring.length];
      // The Saarinen roof's own footprint (no height) is drawn above as its real shape.
      if (part.properties.height == null && Math.abs(pt[0] - SAARINEN_CENTER[0]) < 0.0004
          && Math.abs(pt[1] - SAARINEN_CENTER[1]) < 0.0003) {
        map.setFeatureState({ source: "protomaps", sourceLayer: "buildings", id: part.id },
          { has_parts: true });
      }
      for (const o of outlines) {
        if (flattened.has(o.f.id) || pt[0] < o.box[0] || pt[0] > o.box[2]
            || pt[1] < o.box[1] || pt[1] > o.box[3]) continue;
        if (o.rings.some((r) => inside(pt, r))) {
          flattened.add(o.f.id);
          map.setFeatureState({ source: "protomaps", sourceLayer: "buildings", id: o.f.id },
            { has_parts: true });
        }
      }
    }
  }
  map.on("idle", flattenOutlinesWithParts);

  // ---- tap the monument: a label, and the camera circles it ------------------------
  let orbit = null, label = null;
  function stopOrbit() {
    if (orbit) cancelAnimationFrame(orbit.raf);
    orbit = null;
  }
  function circle() {
    stopOrbit();
    label?.remove();
    label = new maplibregl.Popup({ closeButton: true, offset: 12, className: "map3d-pop" })
      .setLngLat([MONUMENT.lon, MONUMENT.lat])
      .setHTML("<strong>Washington Monument</strong><br>169 m (555 ft) tall")
      .addTo(map);
    if (reduceMotion()) return;
    map.easeTo({ center: [MONUMENT.lon, MONUMENT.lat], zoom: 16.2, pitch: 62, duration: 1500 });
    map.once("moveend", () => {
      if (!on) return;
      const start = performance.now(), from = map.getBearing();
      orbit = { raf: 0 };
      const step = (t) => {
        if (!orbit) return;
        map.setBearing(from + ((t - start) / 1000) * 12);    // 12° a second
        orbit.raf = requestAnimationFrame(step);
      };
      orbit.raf = requestAnimationFrame(step);
    });
  }
  map.on("click", "monument-3d", circle);
  map.on("mouseenter", "monument-3d", () => { map.getCanvas().style.cursor = "pointer"; });
  map.on("mouseleave", "monument-3d", () => { map.getCanvas().style.cursor = ""; });
  // Any touch or drag of the map stops the circling.
  for (const ev of ["mousedown", "touchstart", "wheel"]) map.on(ev, stopOrbit);

  // ---- the look: sky, haze and sunlight while tilted --------------------------------
  function scenery(show) {
    if (show) {
      map.setSky({
        "sky-color": "#BFE0EC", "horizon-color": "#EAF3EE", "fog-color": "#EEF2EB",
        "sky-horizon-blend": 0.6, "horizon-fog-blend": 0.85, "fog-ground-blend": 0.45,
        "atmosphere-blend": 0.6,
      });
      map.setLight({ anchor: "map", position: [1.4, 210, 35], color: "#FFF6E8", intensity: 0.35 });
    }
    for (const l of pois) {
      const [lo, hi] = poiZooms.get(l.id);
      map.setLayerZoomRange(l.id, show ? Math.max(lo, POI_ZOOM_3D) : lo, hi);
    }
  }

  const button = document.createElement("button");
  button.type = "button";
  button.className = "map3d-btn";
  button.textContent = "3D";
  button.setAttribute("aria-pressed", "false");
  button.setAttribute("aria-label", "Show buildings in 3D");
  button.title = "Show buildings in 3D";

  function set(next) {
    on = next;
    dispatchEvent(new CustomEvent("dmv3d", { detail: { on } }));   // station3d.js closes with it
    stopOrbit();
    if (!on) label?.remove();
    button.setAttribute("aria-pressed", String(on));
    button.setAttribute("aria-label", on ? "Back to the flat map" : "Show buildings in 3D");
    button.title = button.getAttribute("aria-label");
    for (const id of ["buildings-3d", "monument-3d", "capitol-dome-3d", "saarinen-3d"]) {
      map.setLayoutProperty(id, "visibility", on ? "visible" : "none");
    }
    scenery(on);
    if (on) {
      map.setMaxPitch(MAX_TILT);
      map.dragRotate.enable(); map.touchZoomRotate.enableRotation(); map.touchPitch.enable();
      map.easeTo({ pitch: TILT, bearing: TURN, zoom: Math.max(map.getZoom(), 15.2),
        duration: reduceMotion() ? 0 : 1200 });
    } else {
      map.dragRotate.disable(); map.touchZoomRotate.disableRotation(); map.touchPitch.disable();
      map.easeTo({ pitch: 0, bearing: 0, duration: reduceMotion() ? 0 : 800 });
      map.once("moveend", () => { if (!on) map.setMaxPitch(60); });
    }
  }
  button.addEventListener("click", () => set(!on));

  map.addControl({
    onAdd() {
      const box = document.createElement("div");
      box.className = "maplibregl-ctrl maplibregl-ctrl-group";
      box.appendChild(button);
      return box;
    },
    onRemove() {},
  }, "bottom-right");
  map.touchPitch.disable();
  window.dmv3d = { set, circle, get on() { return on; } };
});
