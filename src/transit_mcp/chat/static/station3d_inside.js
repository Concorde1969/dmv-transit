// Inside a 3D station guide: the station's model on its own, full screen, where the rider can
// go in close, turn it, hide levels, tap an escalator or elevator to see where it goes, and step
// (or play) along their way from the train to the street or their next train.
//
// The steps come from the way station3d.js draws (station.json's paths, built in Blender on the
// model's own floors and escalators): where it climbs or drops is a ride up or down, and what's
// there in the model (escalator, elevator, stairs, fare gates) names it. Nothing is made up.

import { buildScene, routeMesh, KIND, ROUTE, STEP_FREE, esc, reduceMotion } from "/static/station3d.js";

const FT_PER_M = 3.281;
const BG = 0xe7eee6;                 // the page's ground color (--ground)
const WALKER = 0x1b2621;             // --ink

// ---- camera: turn, zoom and slide with mouse, touch or keys --------------------------------
class Orbit {
  constructor(THREE, camera, el, { onStart, onTap }) {
    Object.assign(this, { THREE, camera, el, onStart, onTap });
    this.target = new THREE.Vector3();
    this.r = 60; this.theta = 0; this.phi = 1;
    this.pointers = new Map();
    const on = (t, f, o) => { el.addEventListener(t, f, o); return () => el.removeEventListener(t, f, o); };
    this.off = [
      on("pointerdown", (e) => this.down(e)),
      on("pointermove", (e) => this.move(e)),
      on("pointerup", (e) => this.up(e)),
      on("pointercancel", (e) => this.pointers.delete(e.pointerId)),
      on("wheel", (e) => { e.preventDefault(); this.onStart(); this.dolly(Math.exp(e.deltaY * 0.0015)); }, { passive: false }),
      on("contextmenu", (e) => e.preventDefault()),
      on("keydown", (e) => this.key(e)),
    ];
  }
  dispose() { this.off.forEach((f) => f()); }
  lookFrom(pos, target) {
    this.target.copy(target);
    const d = pos.clone().sub(target);
    this.r = Math.max(d.length(), 0.01);
    this.theta = Math.atan2(d.x, d.z);
    this.phi = Math.acos(Math.max(-1, Math.min(1, d.y / this.r)));
    this.apply();
  }
  apply() {
    this.phi = Math.max(0.05, Math.min(1.75, this.phi));     // from overhead to just below level
    this.r = Math.max(2.5, Math.min(700, this.r));
    const s = Math.sin(this.phi), t = this.target;
    this.camera.position.set(t.x + this.r * s * Math.sin(this.theta), t.y + this.r * Math.cos(this.phi), t.z + this.r * s * Math.cos(this.theta));
    this.camera.lookAt(t);
    // Further out, start drawing further away: it keeps thin things (edge lights, colour bands)
    // clear of what they sit on, which flickers otherwise.
    const near = Math.max(0.2, Math.min(6, this.r * 0.03));
    if (Math.abs(near / this.camera.near - 1) > 0.05) { this.camera.near = near; this.camera.updateProjectionMatrix(); }
    this.camera.updateMatrixWorld();
  }
  rotate(dx, dy) { this.theta -= dx * 0.006; this.phi -= dy * 0.006; this.apply(); }
  pan(dx, dy) {
    const k = (2 * this.r * Math.tan((this.camera.fov * Math.PI) / 360)) / Math.max(1, this.el.clientHeight);
    const right = new this.THREE.Vector3().setFromMatrixColumn(this.camera.matrix, 0);
    const up = new this.THREE.Vector3().setFromMatrixColumn(this.camera.matrix, 1);
    this.target.addScaledVector(right, -dx * k).addScaledVector(up, dy * k);
    this.apply();
  }
  dolly(f) { this.r *= f; this.apply(); }
  down(e) {
    this.el.setPointerCapture?.(e.pointerId);
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (this.pointers.size === 1) this.tap = { x: e.clientX, y: e.clientY, ok: true };
    else this.tap = null;
    this.onStart();
  }
  move(e) {
    const p = this.pointers.get(e.pointerId);
    if (!p) return;
    if (this.tap && Math.hypot(e.clientX - this.tap.x, e.clientY - this.tap.y) > 6) this.tap.ok = false;
    if (this.pointers.size === 1) {
      const dx = e.clientX - p.x, dy = e.clientY - p.y;
      if (e.buttons & 2 || e.shiftKey || e.ctrlKey) this.pan(dx, dy); else this.rotate(dx, dy);
    } else if (this.pointers.size === 2) {
      const [a, b] = [...this.pointers.values()];
      const before = { d: Math.hypot(a.x - b.x, a.y - b.y), x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      p.x = e.clientX; p.y = e.clientY;
      const after = { d: Math.hypot(a.x - b.x, a.y - b.y), x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      if (after.d > 0) this.dolly(before.d / after.d);
      this.pan(after.x - before.x, after.y - before.y);
      return;
    }
    p.x = e.clientX; p.y = e.clientY;
  }
  up(e) {
    this.pointers.delete(e.pointerId);
    if (this.tap?.ok && !this.pointers.size) this.onTap(e);
    this.tap = null;
  }
  key(e) {
    const step = 0.09, d = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    if (d) {
      e.preventDefault(); this.onStart();
      if (e.shiftKey) this.pan(-d[0] * 40, -d[1] * 40); else this.rotate(d[0] * step / 0.006, d[1] * step / 0.006);
    } else if (e.key === "+" || e.key === "=") { e.preventDefault(); this.onStart(); this.dolly(0.8); }
    else if (e.key === "-" || e.key === "_") { e.preventDefault(); this.onStart(); this.dolly(1.25); }
  }
}

// ---- what's in the model where the way goes --------------------------------------------------
// Escalators, elevators, stairs and fare gates, by the names Blender gives them.
function fixtures(THREE, root, S) {
  root.updateMatrixWorld(true);
  const out = [];
  root.traverse((o) => {
    if (!o.isMesh) return;
    const n = o.name || "", u = o.userData || {};
    let kind = null, label = null;
    if (u.egress !== undefined) {
      const e = S.egresses[u.egress];
      if (e) { kind = e.k; label = `${KIND[e.k] || "Way"} to ${e.to}`; }
    } else if (/^entrance_/.test(n)) {
      kind = /_stairs_/.test(n) ? "stair" : /elevator/.test(n) ? "el" : /_(steps|body|handrail)$/.test(n) ? "esc" : null;
      const which = n.match(/^entrance_([A-Za-z0-9]+)_/)?.[1];
      const ent = (S.labels || []).filter((l) => l.cls === "ent");
      const named = which === "elevator" ? ent.find((l) => /^Elevator/.test(l.text))
        : ent.find((l) => l.text.startsWith(`Entrance ${which} `) || l.text === `Entrance ${which}`);
      const what = kind === "el" ? "Elevator" : kind === "stair" ? "Stairs" : kind === "esc" ? "Escalator" : null;
      if (what) label = named ? `${what} to the street: ${named.text}` : `${what} to the street`;
    } else if (/^fare_.*_(gates|gate_tops|paddles)$/.test(n)) { kind = "gate"; label = "Fare gates"; }
    else if (/^fare_.*_fare_(machines|screens)$/.test(n)) { kind = "fvm"; label = "Fare machines"; }
    if (!kind && !label) return;
    out.push({ mesh: o, kind, label, box: new THREE.Box3().setFromObject(o) });
  });
  return out;
}

// ---- the steps along a way -------------------------------------------------------------------
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const ft = (m) => Math.max(10, Math.round((m * FT_PER_M) / 10) * 10);
const lineWords = (s) => {
  const parts = s.split(/,\s*/);
  return parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}` : parts[0];
};

function placeNamer(S) {
  // Each platform's floor height, from the paths that start on it.
  const floors = [];
  for (const d of S.dirs) {
    const first = Object.values(S.paths?.plat?.[d.id] || {})[0];
    const pts = first && Object.values(first)[0];
    if (!pts) continue;
    const g = S.groups.find((x) => x.id === d.lvl);
    const lines = g?.label.includes(":") ? g.label.split(":")[1].trim() : "";
    const name = lines ? `the ${lineWords(lines)} Line platform` : "the platform";
    // Where the platform is: along its trains (both tracks), at its floor's height.
    const ends = [d.cars[0].pos, d.cars[d.cars.length - 1].pos];
    floors.push({ lvl: d.lvl, y: pts[0][1], name, ends });
  }
  // Distance across the ground from p to the line a-b.
  const off = (p, [a, b]) => {
    const ax = b[0] - a[0], az = b[2] - a[2], L2 = ax * ax + az * az || 1;
    const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * ax + (p[2] - a[2]) * az) / L2));
    return Math.hypot(p[0] - (a[0] + t * ax), p[2] - (a[2] + t * az));
  };
  const mezz = (S.labels || []).filter((l) => l.group === "mezz" && l.cls === "soft");
  return (p) => {
    const f = floors.find((x) => Math.abs(x.y - p[1]) < 1.5 && off(p, x.ends) < 14);
    if (f) return { name: f.name, platform: true };
    let best = null;
    for (const l of mezz) {
      const dy = Math.abs(l.pos[1] - 1.4 - p[1]), dh = Math.hypot(l.pos[0] - p[0], l.pos[2] - p[2]);
      if (dy < 3 && dh < 90 && (!best || dh < best.dh)) best = { dh, text: l.text };
    }
    if (best) return { name: `the ${best.text.replace(/^Mezzanine/, "mezzanine")}`, mezz: true };
    if (Math.abs(p[1]) < 2) return { name: "the street", street: true };
    return { name: "the mezzanine", mezz: true };
  };
}

// The way split where it changes level; short shuffles (a door, a gate) fold into a neighbor.
function segments(pts) {
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + dist(pts[i - 1], pts[i]));
  let segs = [];
  for (let i = 1; i < pts.length; i++) {
    const dy = pts[i][1] - pts[i - 1][1];
    const t = Math.abs(dy) > 0.3 ? (dy > 0 ? "up" : "down") : "level";
    const last = segs[segs.length - 1];
    if (last && last.t === t) { last.b = cum[i]; last.i1 = i; }
    else segs.push({ t, a: cum[i - 1], b: cum[i], i0: i - 1, i1: i });
  }
  for (let k = 0; k < segs.length; k++) {
    const g = segs[k];
    if (g.t !== "level" || g.b - g.a >= 4 || segs.length === 1) continue;
    const prev = segs[k - 1], next = segs[k + 1];
    if (prev) { prev.b = g.b; prev.i1 = g.i1; } else { next.a = g.a; next.i0 = g.i0; }
    segs.splice(k, 1); k--;
  }
  const merged = [];
  for (const g of segs) {
    const last = merged[merged.length - 1];
    if (last && last.t === g.t) { last.b = g.b; last.i1 = g.i1; } else merged.push({ ...g });
  }
  return { cum, segs: merged };
}

function stepsFor(S, focus, way, fix, d2, nextCar) {
  const pts = way.pts, { cum, segs } = segments(pts);
  const total = cum[cum.length - 1];
  const place = placeNamer(S);
  const near = (p, kinds, pad) => fix.find((f) => kinds.includes(f.kind) && f.box.clone().expandByScalar(pad).containsPoint({ x: p[0], y: p[1], z: p[2] }));
  const kindWord = { esc: "escalator", el: "elevator", stair: "stairs", walk: "walkway" };
  // What carries the rider up or down: what the model has there (straight up is an elevator);
  // failing that, for the first, the kind of way off the platform the car advice names.
  const egress = S.egresses[way.key === "free" ? focus.lift : focus.exit];
  let firstRide = true;
  const rideKind = (g) => {
    const first = firstRide;
    firstRide = false;
    const a = pts[g.i0], b = pts[g.i1];
    const run = Math.hypot(b[0] - a[0], b[2] - a[2]), rise = Math.abs(b[1] - a[1]);
    if (run < 3 && rise > 2) return "el";
    const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2];
    return near(mid, ["stair", "esc", "el", "walk"], 1.5)?.kind || (first ? egress?.k : null) || null;
  };
  // Where the way passes the fare gates.
  const gates = [];
  for (let i = 1; i < pts.length; i++) {
    const n = Math.max(1, Math.ceil(dist(pts[i - 1], pts[i])));
    for (let j = 0; j <= n; j++) {
      const t = j / n, p = pts[i - 1].map((v, k) => v + (pts[i][k] - v) * t);
      if (near(p, ["gate"], 0.8)) { gates.push(cum[i - 1] + t * (cum[i] - cum[i - 1])); break; }
    }
  }
  const ent = (S.labels || []).filter((l) => l.cls === "ent");
  const endP = pts[pts.length - 1];
  const entrance = d2 ? null : ent.map((l) => ({ l, d: Math.hypot(l.pos[0] - endP[0], l.pos[2] - endP[2]) }))
    .filter((x) => x.d < 45).sort((a, b) => a.d - b.d)[0]?.l.text.replace(/^Elevator/, "the street elevator");

  const steps = [{ a: 0, b: 0, i0: 0, i1: 0, start: true,
    text: focus.car ? `Get off at car ${focus.car}, the red one.` : "Get off the train here." }];
  const kinds = segs.map((g) => (g.t === "level" ? null : rideKind(g)));
  segs.forEach((g, k) => {
    const at = place(pts[g.i0]), to = place(pts[g.i1]), next = segs[k + 1];
    if (g.t === "level") {
      // A level walkway off the platform is part of the walk.
      const walkway = k === 0 && egress?.k === "walk" ? " and the walkway" : "";
      const where = at.platform ? ` along the platform${walkway}` : at.mezz ? ` across ${at.name}` : "";
      const through = gates.some((s) => s >= g.a - 1 && s <= g.b + 1) ? ", through the fare gates," : "";
      const nk = next ? kinds[k + 1] : null;
      const dest = next ? (nk ? ` to the ${kindWord[nk]}` : ` to the way ${next.t}`)
        : d2 ? ` to where ${nextCar ? `car ${nextCar} of ` : ""}your next train stops`
          : entrance ? ` to ${entrance}` : " to the street";
      steps.push({ ...g, text: `Walk about ${ft(g.b - g.a)} ft${where}${through}${dest}.` });
    } else {
      const w = kinds[k] ? `Take the ${kindWord[kinds[k]]} ${g.t}` : `Go ${g.t}`;
      steps.push({ ...g, text: `${w} to ${to.name}.` });
    }
  });
  const last = pts.length - 1;
  steps.push({ a: total, b: total, i0: last, i1: last, end: true,
    text: d2 ? `Wait here for your next train: ${d2.label}.${nextCar ? ` Car ${nextCar} stops here.` : ""}`
      : entrance ? `You're out at ${entrance}.` : "You're out at the street." });
  return { steps, cum, total };
}

// ---- the view ----------------------------------------------------------------------------
export function openInside({ THREE, S, gltf, focus, routes, end, car, next, opener, onClose }) {
  const motion = !reduceMotion();
  const el = document.createElement("div");
  el.className = "st3d-in";
  el.setAttribute("role", "dialog");
  el.setAttribute("aria-modal", "true");
  el.setAttribute("aria-label", `Inside ${S.name}`);
  const ways = [];
  if (routes.main) ways.push({ key: "main", name: routes.d2 ? "Your way to the next train" : "Your way out", pts: routes.main, color: ROUTE });
  if (routes.stepFree) ways.push({ key: "free", name: "Step-free way", pts: routes.stepFree, color: STEP_FREE });
  el.innerHTML = `
    <canvas class="st3d-cv" tabindex="0" aria-label="3D model of ${esc(S.name)}. Drag to turn, scroll or pinch to zoom, shift-drag or two fingers to slide. Arrow keys turn; plus and minus zoom."></canvas>
    <div class="st3d-labels"></div>
    <div class="st3d-tip" role="status" hidden></div>
    <header class="st3d-top">
      <h2>${esc(S.name)} <span>inside</span></h2>
      <button class="st3d-x" type="button" aria-label="Back to the map">&times;</button>
    </header>
    <div class="st3d-tools" role="group" aria-label="View">
      <button type="button" data-z="0.7" aria-label="Zoom in">+</button>
      <button type="button" data-z="1.4" aria-label="Zoom out">&minus;</button>
      <button type="button" class="st3d-reset" aria-label="Back to this step's view" title="Back to this step's view">&#8634;</button>
      <details class="st3d-levels"><summary>Levels</summary>
        ${S.groups.map((g) => `<label><input type="checkbox" data-g="${esc(g.id)}" checked> ${esc(g.label)}</label>`).join("")}
      </details>
    </div>
    <section class="st3d-steps" aria-label="Your way through the station">
      ${ways.length > 1 ? `<div class="st3d-ways" role="group" aria-label="Which way">${ways.map((w, i) =>
        `<button type="button" data-way="${i}" aria-pressed="${i === 0}"><i style="background:#${w.color.toString(16).padStart(6, "0")}"></i>${esc(w.name)}</button>`).join("")}</div>` : ""}
      <p class="st3d-count"></p>
      <p class="st3d-text" aria-live="polite"></p>
      <div class="st3d-nav">
        <button type="button" class="btn small quiet st3d-back">Back</button>
        ${motion ? `<button type="button" class="btn small quiet st3d-play">Play the walk</button>` : ""}
        <button type="button" class="btn small st3d-next">Next</button>
      </div>
      <p class="st3d-hint">${end === "explore" ? "Tap an escalator or elevator to see where it goes. " : ""}Drag to turn. Scroll or pinch to zoom in close. Tap an escalator or elevator to see where it goes.</p>
    </section>`;
  document.body.appendChild(el);
  const $ = (s) => el.querySelector(s);
  const canvas = $(".st3d-cv"), labelBox = $(".st3d-labels"), tip = $(".st3d-tip");

  // Scene
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.outputEncoding = THREE.sRGBEncoding;
  renderer.toneMapping = THREE.ACESFilmicToneMapping; renderer.toneMappingExposure = 1.05;
  const { scene, root, train } = buildScene(THREE, S, gltf, focus, { inside: true });
  scene.background = new THREE.Color(BG);
  const street = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.9, transparent: true, opacity: 0.28, depthWrite: false });
  root.traverse((o) => { if (o.isMesh && o.material?.name === "mat_street") o.material = street; });
  for (const p of S.pools || []) { const l = new THREE.PointLight(0xffd29a, 1.1, 34, 1.7); l.position.set(...p); scene.add(l); }
  const camera = new THREE.PerspectiveCamera(45, 1, 0.2, 4000);
  const fix = fixtures(THREE, root, S);

  // The ways, and the rider walking one of them.
  const drawn = ways.map((w) => { const m = routeMesh(THREE, w.pts, w.color, 0.55); scene.add(m); return m; });
  const walker = new THREE.Group();
  const wm = new THREE.MeshBasicMaterial({ color: WALKER, depthTest: false, depthWrite: false, transparent: true });
  const body = new THREE.Mesh(new THREE.CylinderGeometry(0.26, 0.3, 1.15, 16), wm); body.position.y = 0.85;
  const head = new THREE.Mesh(new THREE.SphereGeometry(0.24, 16, 12), wm); head.position.y = 1.65;
  const ring = new THREE.Mesh(new THREE.RingGeometry(0.55, 0.85, 32), new THREE.MeshBasicMaterial({ color: 0xffffff, depthTest: false, depthWrite: false, transparent: true, opacity: 0.95, side: THREE.DoubleSide }));
  ring.rotation.x = -Math.PI / 2; ring.position.y = 0.06;
  walker.add(ring, body, head);
  walker.traverse((o) => { o.renderOrder = 40; o.frustumCulled = false; });
  walker.visible = ways.length > 0;
  scene.add(walker);

  // Labels: the levels, entrances, the rider's car and where the way ends.
  const labels = [];
  const label = (text, pos, cls, group) => {
    const d = document.createElement("div");
    d.className = `st3d-lb ${cls}`; d.textContent = text; d.hidden = true;
    labelBox.appendChild(d); labels.push({ el: d, pos: new THREE.Vector3(...pos), group });
  };
  for (const l of S.labels || []) if (l.cls === "ent" || (l.cls === "soft" && l.group === "mezz")) label(l.text, l.pos, l.cls, l.group);
  const cars = focus.dir?.cars;
  if (cars && focus.car) { const c = cars[focus.car - 1]; label(focus.car === 1 ? "Car 1, the front" : `Car ${focus.car}`, [c.pos[0], c.pos[1] + 4.2, c.pos[2]], "car", focus.lvl); }
  if (cars && focus.car !== 1) label("Front of train", [cars[0].pos[0], cars[0].pos[1] + 4.2, cars[0].pos[2]], "soft", focus.lvl);

  // Levels on and off.
  const grp = Object.fromEntries(S.groups.map((g) => [g.id, root.getObjectByName("grp_" + g.id)]));
  const shown = (g) => !g || !grp[g] || grp[g].visible;
  $(".st3d-levels").addEventListener("change", (e) => {
    const id = e.target.dataset?.g;
    if (!id || !grp[id]) return;
    grp[id].visible = e.target.checked;
    train.visible = shown(focus.lvl);
  });

  // Steps
  let way = 0, plan = null, step = 0, sNow = 0;
  const posAt = (s) => {
    const { cum } = plan, pts = ways[way].pts;
    s = Math.max(0, Math.min(plan.total, s));
    let i = 1;
    while (i < cum.length - 1 && cum[i] < s) i++;
    const t = cum[i] > cum[i - 1] ? (s - cum[i - 1]) / (cum[i] - cum[i - 1]) : 0;
    return new THREE.Vector3(...pts[i - 1].map((v, k) => v + (pts[i][k] - v) * t));
  };
  const setWalker = (s) => { sNow = s; if (plan) walker.position.copy(posAt(s)); };

  // A view of one step: from the side, a little above, on the side the camera is already on.
  function frameFor(st) {
    const pts = ways[way]?.pts;
    const box = new THREE.Box3();
    if (pts) for (let i = st.i0; i <= st.i1; i++) box.expandByPoint(new THREE.Vector3(...pts[i]));
    if (st.start && cars && focus.car) box.expandByPoint(new THREE.Vector3(...cars[focus.car - 1].pos));
    if (box.isEmpty()) box.setFromObject(train.children.length ? train : root);
    const c = box.getCenter(new THREE.Vector3()), size = box.getSize(new THREE.Vector3());
    const span = Math.max(size.x, size.y, size.z, 8);
    const r = Math.max(14, Math.min(190, span * 1.35 + 10));
    let dir = pts ? new THREE.Vector3(...pts[st.i1]).sub(new THREE.Vector3(...pts[st.i0])) : new THREE.Vector3(1, 0, 0);
    dir.y = 0;
    if (dir.lengthSq() < 1) dir.set(-Math.sin(orbit.theta), 0, -Math.cos(orbit.theta)).cross(new THREE.Vector3(0, 1, 0));
    dir.normalize();
    const side = new THREE.Vector3(-dir.z, 0, dir.x);
    const cam = camera.position.clone().sub(c); cam.y = 0;
    if (side.dot(cam) < 0) side.negate();
    const elev = 0.62;
    return { target: c, pos: c.clone().addScaledVector(side, r * Math.cos(elev)).add(new THREE.Vector3(0, r * Math.sin(elev), 0)) };
  }

  let flight = null, walk = null, playing = false, pause = 0;
  const ease = (t) => (t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2);
  function fly(v, ms = 1100) {
    if (!motion) { orbit.lookFrom(v.pos, v.target); flight = null; return; }
    flight = { p0: camera.position.clone(), t0: orbit.target.clone(), p1: v.pos, t1: v.target, t: performance.now(), ms };
  }
  function show(k, { animate = true } = {}) {
    if (!plan) return;
    step = Math.max(0, Math.min(plan.steps.length - 1, k));
    const st = plan.steps[step];
    $(".st3d-count").textContent = `Step ${step + 1} of ${plan.steps.length}`;
    $(".st3d-text").textContent = st.text;
    $(".st3d-back").disabled = step === 0;
    $(".st3d-next").disabled = step === plan.steps.length - 1;
    fly(frameFor(st));
    if (animate && motion && st.b > st.a) {
      setWalker(st.a);
      walk = { s0: st.a, s1: st.b, t: performance.now(), ms: Math.max(900, Math.min(4200, (st.b - st.a) * 55)) };
    } else { walk = null; setWalker(st.b); }
  }
  function choose(i) {
    way = i;
    drawn.forEach((m, j) => m.traverse((o) => { if (o.material) o.material.opacity = j === i ? 0.95 : 0.3; }));
    el.querySelectorAll("[data-way]").forEach((b) => b.setAttribute("aria-pressed", String(+b.dataset.way === i)));
    const w = ways[i];
    plan = stepsFor(S, focus, w, fix, routes.d2, next?.car ?? null);
    // The step-free way starts at the car nearest the elevator.
    if (w.key === "free") plan.steps[0].text = car?.elevator_car
      ? `For the elevator, get off at car ${car.elevator_car}.` : "For the elevator, get off here.";
    stop();
    show(0, { animate: false });
  }
  function stop() { playing = false; pause = 0; const b = $(".st3d-play"); if (b) b.textContent = "Play the walk"; }
  function play() {
    if (playing) return stop();
    playing = true; pause = 0; $(".st3d-play").textContent = "Pause";
    if (step >= plan.steps.length - 1) show(0); else show(step + 1);
  }

  // Tap to name what's there.
  const ray = new THREE.Raycaster(), ndc = new THREE.Vector2();
  const visible = (o) => { for (let p = o; p; p = p.parent) if (!p.visible) return false; return true; };
  function onTap(e) {
    const r = canvas.getBoundingClientRect();
    ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    ray.setFromCamera(ndc, camera);
    const pickable = new Map(fix.map((f) => [f.mesh, f.label]));
    let text = null;
    for (const h of ray.intersectObjects([root, train], true)) {
      if (!visible(h.object)) continue;
      if (h.object.userData.car) { text = `Car ${h.object.userData.car}${h.object.userData.car === focus.car ? ", your car" : ""}`; break; }
      if (pickable.get(h.object)) { text = pickable.get(h.object); break; }
    }
    if (!text) { tip.hidden = true; return; }
    tip.textContent = text; tip.hidden = false;
    tip.style.left = `${Math.min(e.clientX - r.left, r.width - 20)}px`;
    tip.style.top = `${e.clientY - r.top}px`;
  }

  const orbit = new Orbit(THREE, camera, canvas, {
    onStart: () => { flight = null; tip.hidden = true; },
    onTap,
  });

  // Start: the station from above, then the first step (or, with no way to show, the train).
  const all = S.views?.all;
  if (all) orbit.lookFrom(new THREE.Vector3(...all.pos), new THREE.Vector3(...all.target));
  if (ways.length) choose(0);
  else {
    el.querySelector(".st3d-steps").classList.add("explore");
    $(".st3d-text").textContent = end === "explore" ? (S.intro || "")
      : end === "board" && focus.car
      ? `Your train stops on this track. Wait where car ${focus.car} stops: it's in red.`
      : "Your train stops on this track.";
    $(".st3d-count").textContent = "";
    if (end !== "explore") fly(frameFor({ i0: 0, i1: 0 }));
  }
  // The model's own camera views (whole station, each level, from above), when browsing.
  if (end === "explore" && S.views) {
    const row = document.createElement("div");
    row.className = "st3d-views";
    row.setAttribute("role", "group");
    row.setAttribute("aria-label", "Views");
    row.innerHTML = Object.entries(S.views).map(([k, v]) => `<button type="button" data-view="${esc(k)}">${esc(v.label)}</button>`).join("");
    $(".st3d-text").after(row);
    row.addEventListener("click", (e) => {
      const v = S.views[e.target.closest("button")?.dataset.view];
      if (!v) return;
      // A level's view hides the street, the ceilings and the other platforms, so it shows;
      // the other views show everything.
      for (const g of S.groups) {
        if (!grp[g.id]) continue;
        const on = !v.lvl || !(g.id === "street" || g.id === "vault" || (S.levels[g.id] && g.id !== v.lvl));
        grp[g.id].visible = on;
        const box = el.querySelector(`[data-g="${g.id}"]`);
        if (box) box.checked = on;
      }
      fly({ pos: new THREE.Vector3(...v.pos), target: new THREE.Vector3(...v.target) });
    });
  }

  // Controls
  $(".st3d-next").addEventListener("click", () => { stop(); show(step + 1); });
  $(".st3d-back").addEventListener("click", () => { stop(); show(step - 1); });
  $(".st3d-play")?.addEventListener("click", play);
  $(".st3d-reset").addEventListener("click", () => (plan ? fly(frameFor(plan.steps[step])) : fly(frameFor({ i0: 0, i1: 0 }))));
  el.querySelectorAll("[data-z]").forEach((b) => b.addEventListener("click", () => { flight = null; orbit.dolly(+b.dataset.z); }));
  el.querySelectorAll("[data-way]").forEach((b) => b.addEventListener("click", () => choose(+b.dataset.way)));
  $(".st3d-x").addEventListener("click", () => close());
  const keys = (e) => {
    if (e.key === "Escape") { e.preventDefault(); close(); return; }
    if (e.key !== "Tab") return;
    const f = [...el.querySelectorAll("button:not([disabled]), summary, input, canvas")].filter((x) => x.offsetParent !== null);
    if (!f.length) return;
    if (e.shiftKey && document.activeElement === f[0]) { e.preventDefault(); f[f.length - 1].focus(); }
    else if (!e.shiftKey && document.activeElement === f[f.length - 1]) { e.preventDefault(); f[0].focus(); }
  };
  document.addEventListener("keydown", keys);

  // Size and draw.
  // The middle of the view sits above the steps card, so what a step shows isn't under it.
  const card = $(".st3d-steps");
  const size = () => {
    const w = el.clientWidth, h = el.clientHeight;
    renderer.setSize(w, h, false); camera.aspect = w / Math.max(1, h);
    const lift = Math.min(h * 0.3, (card.offsetHeight + 16) / 2);
    camera.setViewOffset(w, h, 0, lift, w, h);
    camera.updateProjectionMatrix();
  };
  const ro = new ResizeObserver(size); ro.observe(el); ro.observe(card); size();
  const v = new THREE.Vector3();
  let raf = 0;
  function frame(now) {
    raf = requestAnimationFrame(frame);
    if (flight) {
      const t = Math.min(1, (now - flight.t) / flight.ms), e = ease(t);
      orbit.lookFrom(flight.p0.clone().lerp(flight.p1, e), flight.t0.clone().lerp(flight.t1, e));
      if (t >= 1) flight = null;
    }
    if (walk) {
      const t = Math.min(1, (now - walk.t) / walk.ms);
      setWalker(walk.s0 + (walk.s1 - walk.s0) * t);
      if (t >= 1) { walk = null; if (playing) pause = now + 900; }
    } else if (playing && pause && now > pause) {
      pause = 0;
      if (step < plan.steps.length - 1) show(step + 1); else stop();
    } else if (playing && !pause && !flight && plan.steps[step].b <= plan.steps[step].a) pause = now + 1400;
    renderer.render(scene, camera);
    const w = canvas.clientWidth, h = canvas.clientHeight;
    for (const l of labels) {
      v.copy(l.pos).project(camera);
      const on = shown(l.group) && v.z < 1 && Math.abs(v.x) < 1.05 && Math.abs(v.y) < 1.05;
      l.el.hidden = !on;
      if (on) l.el.style.transform = `translate(${((v.x + 1) / 2) * w}px,${((1 - v.y) / 2) * h}px) translate(-50%,-100%)`;
    }
  }
  raf = requestAnimationFrame(frame);
  (ways.length ? $(".st3d-next") : $(".st3d-x")).focus();

  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    cancelAnimationFrame(raf);
    ro.disconnect(); orbit.dispose();
    document.removeEventListener("keydown", keys);
    renderer.dispose(); renderer.forceContextLoss?.();
    el.remove();
    onClose?.();
    if (opener?.isConnected) opener.focus();
  }
  return { close };
}
