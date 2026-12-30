// 3D station guides: unofficial models of a few Metro stations, drawn on the map where the
// stations really are, at their real depth. Underground, the street turns see-through above
// them and the buildings fade, so the platforms, mezzanines and escalators show beneath.
//
// A Metro ride in a trip offers "See ... in 3D" when one of its stations has a model, and so
// does the station's popup in Explore (end "explore": the whole station, no train). The
// guide shows the rider's train on its track, the car the trip names in red, and the
// escalator (or stairs, or elevator) to their exit or next train, lit up.
//
// The models are built in Blender from WMATA's GTFS station layouts and u/eable2's platform
// diagrams (the same diagrams the car advice comes from). station.json gives each model's
// place on the map (geo), each level's WMATA code, its trains and its exits, with positions
// along the platform in the diagrams' own units, so they match the planner's advice exactly.
// three.js is loaded only when a guide opens.
//
// "Walk through it" opens the same model on its own, full screen (station3d_inside.js): there
// the rider can go in close, turn it, hide levels, tap an escalator to see where it goes, and
// step (or play) along their way through the station.

import * as ML from "/static/map/vendor/maplibre-gl.mjs";

const maplibregl = ML.default || ML;
const BASE = "/static/stations3d";
// Each level's WMATA code -> the model that has it.
const MODELS = { D03: "lenfant", F03: "lenfant", A01: "metro_center", C01: "metro_center",
  B01: "gallery_place", F01: "gallery_place", C10: "dca", B03: "union_station", N10: "dulles" };
export const KIND = { esc: "Escalator", stair: "Stairs", el: "Elevator", walk: "Walkway", exit: "Exit" };
const LAYER = "station-3d";
const GROUND = 0xeef2eb;          // the basemap's land color: the see-through street
export const reduceMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
export const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

let libs = null;
export function three() {
  libs ??= Promise.all([
    import("/static/vendor/three/three.module.js"),
    import("/static/vendor/three/GLTFLoader.js"),
    import("/static/vendor/three/meshopt_decoder.module.js"),
  ]).then(async ([THREE, { GLTFLoader }, { MeshoptDecoder }]) => {
    await MeshoptDecoder.ready;
    const loader = new GLTFLoader();
    loader.setMeshoptDecoder(MeshoptDecoder);
    return { THREE, loader };
  });
  return libs;
}

const stations = {};               // id -> Promise of { S, gltf }
function station(id) {
  stations[id] ??= (async () => {
    const S = await (await fetch(`${BASE}/${id}/station.json`, { cache: "no-cache" })).json();
    const { loader } = await three();
    const gltf = await loader.loadAsync(`${BASE}/${id}/model.glb?v=${S.build}`);
    return { S, gltf };
  })().catch((e) => { delete stations[id]; throw e; });
  return stations[id];
}

// ---- where a model point is on the map -----------------------------------------------------
// Model frame: x along geo.x_axis ([east, south]), y up from street level, z 90° clockwise of x.
function toWorld(geo, x, z) {
  const [xe, xs] = geo.x_axis;
  return { east: x * xe - z * xs, south: x * xs + z * xe };
}
function toLngLat(geo, x, z) {
  const { east, south } = toWorld(geo, x, z);
  return [geo.lon + east / (111320 * Math.cos(geo.lat * Math.PI / 180)), geo.lat - south / 111320];
}

// ---- the layer ------------------------------------------------------------------------------
let guide = null;                  // what's on the map now

// inside: for the full-screen view (station3d_inside.js), which draws its own street.
export function buildScene(THREE, S, gltf, focus, { inside = false } = {}) {
  const scene = new THREE.Scene();
  scene.add(new THREE.HemisphereLight(0xfff8ee, 0xe0b98c, 0.8));
  const key = new THREE.DirectionalLight(0xffffff, 0.55); key.position.set(-80, 160, 90); scene.add(key);
  const under = new THREE.DirectionalLight(0xffe2bd, 0.45); under.position.set(30, -100, 40); scene.add(under);

  const root = gltf.scene.clone(true);
  const tpl = root.getObjectByName("grp_tpl");
  const carMesh = tpl?.getObjectByName("train_car");
  tpl?.removeFromParent();
  const std = (o) => new THREE.MeshStandardMaterial({ roughness: 0.8, metalness: 0, ...o });
  const hi = std({ color: 0xd4122e, emissive: 0xd4122e, emissiveIntensity: 0.5 });
  const hiGlass = std({ color: 0xd4122e, emissive: 0xd4122e, emissiveIntensity: 0.35, transparent: true, opacity: 0.55, depthWrite: false });
  const lamp = new THREE.MeshBasicMaterial({ color: 0xfff1c9, toneMapped: false });
  const see = {};                  // the vaults and roofs, faint, so what's under them shows
  root.traverse((o) => {
    if (!o.isMesh) return;
    o.frustumCulled = false;
    const k = o.material.name.replace(/^mat_/, ""), u = o.userData;
    if (k === "street") o.visible = inside;                      // on the map, the map is the street
    else if (k === "lamp" || k === "glow") o.material = lamp;
    else if (k === "vault" || k === "roof" || k === "glass") {
      see[k] ??= Object.assign(o.material.clone(), { transparent: true, depthWrite: false,
        side: THREE.DoubleSide, opacity: k === "glass" ? 0.35 : 0.2 });
      o.material = see[k];
    }
    if (u.egress !== undefined && u.hl && focus.egresses.has(u.egress)) o.material = u.hl === "glass" ? hiGlass : hi;
  });
  // The rider's level stays solid; the levels and mezzanines around it fade, so it shows.
  const faded = new Map();
  for (const g of S.groups) {
    if (!focus.lvl || [focus.lvl, "street", "vault"].includes(g.id)) continue;
    root.getObjectByName("grp_" + g.id)?.traverse((o) => {
      if (!o.isMesh || o.material === hi || o.material === hiGlass || o.material === lamp) return;
      if (!faded.has(o.material)) faded.set(o.material, Object.assign(o.material.clone(),
        { transparent: true, depthWrite: false, opacity: Math.min(o.material.opacity, 0.3) }));
      o.material = faded.get(o.material);
    });
  }
  scene.add(root);

  // The rider's train, with their car in red.
  const train = new THREE.Group();
  train.name = "train";
  if (focus.dir && carMesh) {
    const body = Object.assign(carMesh.material.clone(), { transparent: true, opacity: 0.85, depthWrite: false, side: THREE.DoubleSide });
    focus.dir.cars.forEach((c, i) => {
      const m = new THREE.Mesh(carMesh.geometry, i + 1 === focus.car ? hi : body);
      m.position.set(...c.pos); m.rotation.y = c.rotY; m.frustumCulled = false;
      m.userData.car = i + 1;
      train.add(m);
    });
  }
  scene.add(train);

  // The street, see-through: a pale sheet at street level over everything underground.
  const box = new THREE.Box3().setFromObject(root);
  const veil = new THREE.Mesh(new THREE.PlaneGeometry(box.max.x - box.min.x + 60, box.max.z - box.min.z + 60),
    new THREE.MeshBasicMaterial({ color: GROUND, transparent: true, opacity: 0.3, depthWrite: false, toneMapped: false }));
  veil.rotation.x = -Math.PI / 2;
  veil.position.set((box.min.x + box.max.x) / 2, 0.05, (box.min.z + box.max.z) / 2);
  veil.renderOrder = 10; veil.frustumCulled = false;
  if (box.min.y < -3 && !inside) scene.add(veil);               // only over stations underground
  return { scene, root, train };
}

function makeLayer(THREE, map, S, scene, labels) {
  const geo = S.geo;
  const o = maplibregl.MercatorCoordinate.fromLngLat([geo.lon, geo.lat], 0);
  const s = o.meterInMercatorCoordinateUnits(), [xe, xs] = geo.x_axis;
  // model (x, y up, z) -> mercator (x east, y south, z up)
  const place = new THREE.Matrix4().set(
    s * xe, 0, -s * xs, o.x,
    s * xs, 0, s * xe, o.y,
    0, s, 0, o.z,
    0, 0, 0, 1);
  const camera = new THREE.Camera();
  const v = new THREE.Vector4();
  let renderer;
  return {
    id: LAYER, type: "custom", renderingMode: "3d",
    onAdd(_map, gl) {
      renderer = new THREE.WebGLRenderer({ canvas: map.getCanvas(), context: gl, antialias: true });
      renderer.autoClear = false;
      renderer.outputEncoding = THREE.sRGBEncoding;
      renderer.toneMapping = THREE.ACESFilmicToneMapping; renderer.toneMappingExposure = 1.05;
    },
    render(_gl, args) {
      const m = args?.defaultProjectionData?.mainMatrix || args;
      camera.projectionMatrix = new THREE.Matrix4().fromArray(m).multiply(place);
      renderer.resetState();
      renderer.render(scene, camera);
      // The labels follow their points on screen.
      const c = map.getCanvas(), w = c.clientWidth, h = c.clientHeight;
      for (const l of labels) {
        v.set(...l.pos, 1).applyMatrix4(camera.projectionMatrix);
        const show = v.w > 0 && Math.abs(v.x / v.w) < 1.05 && Math.abs(v.y / v.w) < 1.05;
        l.el.hidden = !show;
        if (show) l.el.style.transform = `translate(${((v.x / v.w + 1) / 2) * w}px,${((1 - v.y / v.w) / 2) * h}px) translate(-50%,-100%)`;
      }
    },
    onRemove() { renderer?.dispose?.(); },
  };
}

// ---- the way through the station --------------------------------------------------------------
// station.json's paths (built in Blender on the model's own floors, escalators and fare gates):
// plat[dir][car][egress] from a car's doors to an egress, and out[egress][target] from there to
// a street entrance ("ent:<GTFS id>") or to a car of a train on the other level ("dir:<id>:<car>").
export const ROUTE = 0xd4122e, STEP_FREE = 0x0f8b8d;
const span = (p) => p.reduce((s, q, i) => (i ? s + Math.hypot(q[0] - p[i - 1][0], q[1] - p[i - 1][1], q[2] - p[i - 1][2]) : 0), 0);
function join(...parts) {
  const out = [];
  for (const p of parts) {
    if (!p) return null;
    for (const q of p) {
      const l = out[out.length - 1];
      if (!l || Math.hypot(l[0] - q[0], l[1] - q[1], l[2] - q[2]) > 0.05) out.push(q);
    }
  }
  return out.length > 1 ? out : null;
}
function pickOut(outs, prefix, want) {
  if (!outs) return null;
  const all = Object.entries(outs).filter(([k]) => k.startsWith(prefix)).sort((a, b) => span(a[1]) - span(b[1]));
  const best = all[0]?.[1] || null;
  // The trip's own entrance (or next car), unless it's far out of the way from the escalator
  // the car advice names: then the way out at that escalator's end, which is where the rider goes.
  if (want && outs[want] && (!best || span(outs[want]) <= 1.3 * span(best) + 30)) return outs[want];
  return best;
}
// next: the next ride's { at: { code, side }, car } when the rider changes trains here.
export function routesFor(S, focus, car, next) {
  const P = S.paths;
  if (!P || !focus.dir || focus.exit < 0) return {};
  let prefix, want, want2, d2 = null;
  if (next?.at) {
    const lvl2 = Object.keys(S.levels).find((k) => S.levels[k] === next.at.code);
    d2 = S.dirs.find((d) => d.lvl === lvl2 && d.eside === next.at.side);
    if (!d2 || lvl2 === focus.lvl) return {};
    prefix = `dir:${d2.id}:`;
    want = want2 = next.car ? prefix + next.car : null;
  } else {
    prefix = "ent:";
    want = car?.entrance ? `ent:${car.entrance}` : null;
    want2 = car?.elevator_entrance ? `ent:${car.elevator_entrance}` : null;
  }
  const way = (egress, carN, w) => (egress < 0 || !carN ? null
    : join(P.plat[focus.dir.id]?.[carN]?.[egress], pickOut(P.out[egress], prefix, w)));
  const main = way(focus.exit, focus.car, want);
  const stepFree = focus.lift >= 0 && focus.lift !== focus.exit ? way(focus.lift, car?.elevator_car, want2) : null;
  return { main, stepFree, d2 };
}

// size: 1 on the map; smaller in the full-screen view, where the camera comes in close.
export function routeMesh(THREE, pts, color, size = 1) {
  const g = new THREE.Group();
  const path = new THREE.CurvePath();
  for (let i = 1; i < pts.length; i++) path.add(new THREE.LineCurve3(new THREE.Vector3(...pts[i - 1]), new THREE.Vector3(...pts[i])));
  // Drawn over everything, so the way shows through floors and walls.
  const mat = new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.95, depthTest: false, depthWrite: false, toneMapped: false });
  const L = path.getLength();
  g.add(new THREE.Mesh(new THREE.TubeGeometry(path, Math.max(16, Math.round(L * 2)), 0.5 * size, 8, false), mat));
  const cone = new THREE.ConeGeometry(1.15 * size, 2.4 * size, 14), up = new THREE.Vector3(0, 1, 0);
  for (let s = 6 * size; s < L - 4 * size; s += 12 * size) {   // arrows the way to go
    const m = new THREE.Mesh(cone, mat);
    m.position.copy(path.getPointAt(s / L));
    m.quaternion.setFromUnitVectors(up, path.getTangentAt(s / L));
    g.add(m);
  }
  const dot = new THREE.Mesh(new THREE.SphereGeometry(1.4 * size, 18, 12), mat);
  dot.position.set(...pts[pts.length - 1]);
  g.add(dot);
  g.traverse((o) => { o.renderOrder = 30; o.frustumCulled = false; });
  return g;
}

// ---- what the rider asked to see -------------------------------------------------------------
// end: "alight" (with the trip's car advice) or "board"; at: { code, side } from leg.platforms.
export function focusFor(S, end, at, car) {
  const lvl = Object.keys(S.levels).find((k) => S.levels[k] === at.code);
  const dir = S.dirs.find((d) => d.lvl === lvl && d.eside === at.side) || null;
  const serves = (e) => e.lvl === lvl && (e.side === "both" || e.side === dir?.side);
  const near = (x, el) => S.egresses.findIndex((e) => serves(e) && (e.k === "el") === el && Math.abs(e.x - x) < 0.6);
  const egresses = new Set();
  let exit = -1, lift = -1;
  if (end === "alight" && car?.x != null) {
    exit = near(car.x, car.kind === "elevator");
    if (exit >= 0) egresses.add(exit);
    if (car.elevator_x != null) { lift = near(car.elevator_x, true); if (lift >= 0) egresses.add(lift); }
  }
  return { lvl, dir, car: car?.car ?? null, egresses, exit, lift };
}

function labelEls(S, focus, routes) {
  const box = document.createElement("div");
  box.className = "st3d-labels";
  const out = [];
  const add = (text, pos, cls) => {
    const el = document.createElement("div");
    el.className = `st3d-lb ${cls}`; el.textContent = text; el.hidden = true;
    box.appendChild(el); out.push({ el, pos });
  };
  const cars = focus.dir?.cars;
  if (cars) {
    if (focus.car !== 1) add("Front of train", [cars[0].pos[0], cars[0].pos[1] + 4.2, cars[0].pos[2]], "soft");
    if (focus.car) { const c = cars[focus.car - 1]; add(focus.car === 1 ? "Car 1, the front" : `Car ${focus.car}`, [c.pos[0], c.pos[1] + 4.2, c.pos[2]], "car"); }
  }
  for (const i of [focus.exit, focus.lift]) {
    const e = S.egresses[i];
    if (e) add(KIND[e.k] || "Way out", e.anchor, "exit");
  }
  for (const l of S.labels || []) if (l.cls === "ent") add(l.text, l.pos, "ent");
  const end = routes.main?.[routes.main.length - 1];
  if (end) add(routes.d2 ? `Board ${routes.d2.label.split(" toward ")[0]} here` : "Out to the street", [end[0], end[1] + 2.2, end[2]], "car");
  return { box, labels: out };
}

function card(S, end, focus, carText, routes) {
  const el = document.createElement("section");
  el.className = "st3d-card";
  el.setAttribute("aria-label", `${S.name} in 3D`);
  const what = end === "explore" ? esc(S.intro || "")
    : end === "alight"
    ? (carText ? esc(carText) : "Where your train stops.")
    : focus.car
      ? `Your train stops on this track. Wait where car ${focus.car} stops (in red): ${esc(carText)}`
      : "Your train stops on this track.";
  el.innerHTML = `<div class="st3d-head"><h2>${esc(S.name)} <span>in 3D</span></h2>
      <button class="st3d-close" type="button" aria-label="Close the 3D station">&times;</button></div>
    ${focus.dir ? `<p class="st3d-dir">${esc(focus.dir.label)}</p>` : ""}
    <p>${what}</p>
    ${routes.main ? `<p class="st3d-key"><span><i class="st3d-sw" style="background:#d4122e"></i>Your way ${routes.d2 ? "to the next train" : "out"}</span>${
      routes.stepFree ? `<span><i class="st3d-sw" style="background:#0f8b8d"></i>Step-free way</span>` : ""}</p>` : ""}
    <button class="btn small st3d-inside" type="button">${routes.main ? "Walk through it step by step" : "Look around inside"}</button>
    <p class="st3d-fine">Unofficial model from WMATA's station layouts and u/eable2's platform diagrams.
      Drag to turn; what's underground shows through the street.</p>`;
  el.querySelector(".st3d-close").addEventListener("click", close);
  return el;
}

function close() {
  const map = window.dmvMap;
  if (!guide || !map) return;
  if (map.getLayer(LAYER)) map.removeLayer(LAYER);
  if (map.getLayer("buildings-3d") && guide.buildings != null)
    map.setPaintProperty("buildings-3d", "fill-extrusion-opacity", guide.buildings);
  if (guide.maxZoom != null) map.setMaxZoom(guide.maxZoom);
  guide.inside?.close();
  guide.card.remove(); guide.labels.remove();
  guide = null;
}

async function open({ end, at, car, carText, next }) {
  const map = window.dmvMap, id = MODELS[at?.code];
  if (!map || !id) return;
  close();
  const pending = { card: document.createElement("div"), labels: document.createElement("div") };
  pending.card.className = "st3d-card st3d-loading"; pending.card.textContent = "Loading the 3D station…";
  map.getContainer().appendChild(pending.card);
  guide = pending;
  let THREE, S, gltf;
  try {
    ({ THREE } = await three());
    ({ S, gltf } = await station(id));
  } catch {
    pending.card.textContent = "The 3D station couldn't load here.";
    setTimeout(() => { if (guide === pending) close(); }, 4000);
    return;
  }
  if (guide !== pending) return;            // closed or replaced while loading
  pending.card.remove();
  // Browsing (from Explore): every level solid, no train.
  const focus = end === "explore" ? { lvl: null, dir: null, car: null, egresses: new Set(), exit: -1, lift: -1 }
    : focusFor(S, end, at, car);
  const { scene } = buildScene(THREE, S, gltf, focus);
  const routes = end === "alight" ? routesFor(S, focus, car, next) : {};
  if (routes.stepFree) scene.add(routeMesh(THREE, routes.stepFree, STEP_FREE));
  if (routes.main) scene.add(routeMesh(THREE, routes.main, ROUTE));
  const { box, labels } = labelEls(S, focus, routes);
  const c = card(S, end, focus, carText, routes);
  map.getContainer().appendChild(c);
  dispatchEvent(new CustomEvent("dmvstation3d", { detail: { open: true } }));   // Explore folds out of its way
  guide = { card: c, labels: box, buildings: null, maxZoom: map.getMaxZoom(), inside: null };
  // Close enough to see the way through: past the basemap's usual limit while a guide is open.
  map.setMaxZoom(Math.max(guide.maxZoom, 20.5));
  const mine = guide;
  c.querySelector(".st3d-inside").addEventListener("click", async (ev) => {
    const btn = ev.currentTarget;
    btn.disabled = true;
    try {
      const { openInside } = await import("/static/station3d_inside.js");
      if (guide !== mine) return;
      mine.inside = openInside({ THREE, S, gltf, focus, routes, end, car, next, opener: btn,
        onClose: () => { if (mine.inside) mine.inside = null; } });
    } finally { btn.disabled = false; }
  });

  // The card is up already (its inside view needs no map); the model waits for the map itself,
  // which on a slow connection can still be loading.
  if (!map.getLayer("others-line")) await new Promise((res) => map.once("load", res));
  if (guide !== mine) return;               // closed or replaced meanwhile
  map.getContainer().appendChild(box);
  window.dmv3d?.on || window.dmv3d?.set(true);
  if (map.getLayer("buildings-3d")) {
    guide.buildings = map.getPaintProperty("buildings-3d", "fill-extrusion-opacity") ?? 0.92;
    map.setPaintProperty("buildings-3d", "fill-extrusion-opacity", 0.25);
  }
  const before = map.getLayer("buildings-3d") ? "buildings-3d" : map.getStyle().layers.find((l) => l.type === "symbol")?.id;
  map.addLayer(makeLayer(THREE, map, S, scene, labels), before);

  // Look across the platform at the rider's exit (or the middle of their train).
  const cars = focus.dir?.cars;
  const e = S.egresses[focus.exit];
  const target = e ? e.anchor : cars ? cars[Math.floor(cars.length / 2)].pos : S.views?.all?.target || [0, -15, 0];
  let bearing = map.getBearing();
  if (cars) {
    const a = toWorld(S.geo, cars[0].pos[0], cars[0].pos[2]), b = toWorld(S.geo, cars[7].pos[0], cars[7].pos[2]);
    const along = Math.atan2(b.east - a.east, -(b.south - a.south)) * 180 / Math.PI;
    bearing = [along - 90, along + 90].map((x) => ((x + 540) % 360) - 180).sort((p, q) => Math.abs(p) - Math.abs(q))[0];
  }
  // With a route, frame the whole of it.
  let zoom = 18, aim = target;
  if (routes.main) {
    const pts = routes.main;
    const xs = pts.map((p) => p[0]), zs = pts.map((p) => p[2]), ys = pts.map((p) => p[1]);
    const [x0, x1, z0, z1] = [Math.min(...xs), Math.max(...xs), Math.min(...zs), Math.max(...zs)];
    aim = [(x0 + x1) / 2, ys.reduce((a, b) => a + b, 0) / ys.length, (z0 + z1) / 2];
    const c2 = map.getCanvas(), px = 0.55 * Math.min(c2.clientWidth, c2.clientHeight);
    const metres = Math.max(x1 - x0, z1 - z0, 40);
    zoom = Math.max(16.9, Math.min(18, Math.log2((40075016 * Math.cos(S.geo.lat * Math.PI / 180) * px) / (512 * metres))));
  }
  const pitch = 58, depth = Math.max(0, -aim[1]);
  // A point this deep sits on screen where the street a little nearer the camera would:
  // aim there so it's in the middle.
  const back = depth * Math.tan(pitch * Math.PI / 180);
  const [lon, lat] = toLngLat(S.geo, aim[0], aim[2]);
  const rad = bearing * Math.PI / 180;
  const center = [lon - (back * Math.sin(rad)) / (111320 * Math.cos(lat * Math.PI / 180)), lat - (back * Math.cos(rad)) / 111320];
  map.flyTo({ center, zoom, pitch, bearing, duration: reduceMotion() ? 0 : 1600, essential: true });
}

addEventListener("dmv3d", (e) => { if (!e.detail.on) close(); });   // the 3D view turned off

window.dmvStation3d = {
  has: (code) => !!MODELS[code],
  // A WMATA station's GTFS id (STN_D03_F03) -> one of its codes that has a model, or null.
  codeFor: (stopId) => String(stopId || "").replace(/^STN_/, "").split("_").find((c) => MODELS[c]) || null,
  model: (code) => MODELS[code] || null,
  open,
  close,
};
