// 3D view (prototype): buildings rise from the basemap's own footprints, the map tilts,
// and rotating and tilting by hand are allowed while it's on. A "3D" button sits above
// the zoom buttons; off again, the map is flat and north-up as before.
//
// Heights come from the basemap (OpenStreetMap). Where a building has none, it gets a
// low default and a paler color, so the ones drawn at their real height stand out.

const DEFAULT_HEIGHT = 8;      // meters, for buildings without a recorded height
const MIN_ZOOM = 13;           // buildings only when zoomed in this far
const TILT = 55, TURN = -17;   // the view when 3D comes on

function whenMap(go, tries = 0) {
  const map = window.dmvMap;
  if (!map) {
    if (tries < 200) setTimeout(() => whenMap(go, tries + 1), 100);
    return;
  }
  if (map.isStyleLoaded()) go(map); else map.once("load", () => go(map));
}

whenMap((map) => {
  const flat = map.getStyle().layers.filter((l) => l["source-layer"] === "buildings");
  if (!map.getSource("protomaps") || !flat.length) return;   // no basemap: no 3D
  let on = false;

  // Beneath the basemap's labels, so street and place names stay readable.
  const firstLabel = map.getStyle().layers.find((l) => l.type === "symbol")?.id;
  const height = ["coalesce", ["get", "height"], DEFAULT_HEIGHT];
  map.addLayer({
    id: "buildings-3d", type: "fill-extrusion", source: "protomaps",
    "source-layer": "buildings", minzoom: MIN_ZOOM,
    layout: { visibility: "none" },
    paint: {
      "fill-extrusion-height": ["interpolate", ["linear"], ["zoom"],
        MIN_ZOOM, 0, MIN_ZOOM + 1, height],
      "fill-extrusion-base": ["coalesce", ["get", "min_height"], 0],
      // Known heights in the site's greens, darker the taller; unknown ones pale.
      "fill-extrusion-color": ["case", ["has", "height"],
        ["interpolate", ["linear"], ["get", "height"],
          5, "#CFDCCB", 20, "#A9C4B4", 60, "#6F9C8E", 150, "#3C6E66"],
        "#E4E9E1"],
      "fill-extrusion-opacity": 0.9,
      "fill-extrusion-vertical-gradient": true,
    },
  }, firstLabel);

  const button = document.createElement("button");
  button.type = "button";
  button.className = "map3d-btn";
  button.textContent = "3D";
  button.setAttribute("aria-pressed", "false");
  button.setAttribute("aria-label", "Show buildings in 3D");
  button.title = "Show buildings in 3D";

  function set(next) {
    on = next;
    button.setAttribute("aria-pressed", String(on));
    button.setAttribute("aria-label", on ? "Back to the flat map" : "Show buildings in 3D");
    button.title = button.getAttribute("aria-label");
    map.setLayoutProperty("buildings-3d", "visibility", on ? "visible" : "none");
    for (const l of flat) map.setLayoutProperty(l.id, "visibility", on ? "none" : "visible");
    if (on) {
      map.dragRotate.enable(); map.touchZoomRotate.enableRotation(); map.touchPitch.enable();
      map.easeTo({ pitch: TILT, bearing: TURN, zoom: Math.max(map.getZoom(), 15.2),
        duration: matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 1200 });
    } else {
      map.dragRotate.disable(); map.touchZoomRotate.disableRotation(); map.touchPitch.disable();
      map.easeTo({ pitch: 0, bearing: 0,
        duration: matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 800 });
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
  window.dmv3d = { set, get on() { return on; } };
});
