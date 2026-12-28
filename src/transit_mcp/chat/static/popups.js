// Map popups that stay on screen and clear of everything drawn over the map.
//
// MapLibre keeps a popup inside the map's own edges, but the map fills the page: the
// logo and Menu, the panel (a sheet on phones), the Explore card and the departure board
// all sit on top of it. So:
//   - on a phone the popup docks as a card at the foot of the screen, over the folded
//     sheet's bar, and the map glides the tapped spot into the clear space above it;
//   - on a larger screen it stays a bubble by the spot, and the map pans just enough to
//     bring it clear of the cards and panel (it scrolls if it is taller than the room).
// It follows its own content: routes that load afterwards, a list that grows.

const isPhone = () => matchMedia("(max-width: 720px)").matches;
const reduceMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
const GAP = 12;          // between a popup and whatever it keeps clear of
const SPOT = 36;         // room kept around the tapped spot on a phone

// The sheet changes height over .28 s (app.css), and the map's padding follows it;
// setting the padding stops a camera move, so a glide waits for the sheet to settle.
let sheetMovedAt = 0;
new MutationObserver(() => { sheetMovedAt = performance.now(); })
  .observe(document.body, { attributes: true, attributeFilter: ["class"] });

const shown = (el) => {
  if (!el || el.hidden) return null;
  const r = el.getBoundingClientRect();
  return r.width && r.height && getComputedStyle(el).visibility !== "hidden" ? r : null;
};
const overlays = () => [
  document.querySelector(".brand"), document.querySelector(".topbar"),
  document.getElementById("exploreCard"), document.querySelector(".board-card"),
].map(shown).filter(Boolean);

// The open part of the screen: below the logo and Menu, beside the desktop panel.
function freeArea() {
  const area = { top: GAP, bottom: innerHeight - GAP, left: GAP, right: innerWidth - GAP };
  const brand = shown(document.querySelector(".brand")), bar = shown(document.querySelector(".topbar"));
  area.top = Math.max(area.top, (brand?.bottom || 0) + GAP, (bar?.bottom || 0) + GAP);
  if (!isPhone()) {
    const minimized = document.body.classList.contains("minimized");
    const panel = shown(document.getElementById(minimized ? "peek" : "panel"));
    if (panel && !minimized && panel.right < innerWidth / 2) area.left = panel.right + GAP;
    if (panel && minimized) area.bottom = panel.top - GAP;
  }
  return area;
}

// The side cards (Explore, the departure board) keep their column clear when there is
// room for the popup beside them.
function sideCards(area, width) {
  let right = area.right;
  for (const r of [document.getElementById("exploreCard"), document.querySelector(".board-card")].map(shown)) {
    if (r && r.left > innerWidth / 2 && r.left - GAP - area.left >= width) right = Math.min(right, r.left - GAP);
  }
  return right;
}

function fitBubble(map, popup, box) {
  const el = popup.getElement();
  if (!el?.isConnected) return;
  const area = freeArea();
  box.style.maxHeight = `${Math.max(160, area.bottom - area.top - 40)}px`;
  const r = el.querySelector(".maplibregl-popup-content").getBoundingClientRect();
  const right = sideCards(area, r.width);
  let dx = 0, dy = 0;
  if (r.left < area.left) dx = area.left - r.left;
  else if (r.right > right) dx = right - r.right;
  if (r.top < area.top) dy = area.top - r.top;
  else if (r.bottom > area.bottom) dy = area.bottom - r.bottom;
  // The bubble moves with the map: to move it right, the map pans left.
  if (Math.abs(dx) > 1 || Math.abs(dy) > 1) {
    map.panBy([-Math.round(dx), -Math.round(dy)], { duration: reduceMotion() ? 0 : 300 });
  }
}

function fitDocked(map, popup, box, at) {
  const el = popup.getElement();
  if (!el?.isConnected) return;
  const area = freeArea();
  const above = Math.max(area.top, ...overlays().filter((r) => r.top < innerHeight / 2).map((r) => r.bottom + GAP));
  // The card takes at most about half the screen, and scrolls past that.
  box.style.maxHeight = `${Math.round(Math.max(160, Math.min(innerHeight * 0.5, innerHeight - above - 120)))}px`;
  const card = el.getBoundingClientRect();
  const p = map.project(at), clear = { top: above + SPOT, bottom: card.top - SPOT, left: SPOT, right: innerWidth - SPOT };
  if (p.y >= clear.top && p.y <= clear.bottom && p.x >= clear.left && p.x <= clear.right) return;
  const to = { x: Math.min(Math.max(p.x, clear.left), clear.right), y: (above + card.top) / 2 };
  const glide = () => map.panBy([Math.round(p.x - to.x), Math.round(p.y - to.y)], { duration: reduceMotion() ? 0 : 350 });
  const wait = 340 - (performance.now() - sheetMovedAt);
  if (wait > 0) setTimeout(() => { if (el.isConnected) fitDocked(map, popup, box, at); }, wait);
  else glide();
}

// Place `popup` (already on the map) and keep it placed. `box` is its content element.
export function placePopup(map, popup, box) {
  const el = popup.getElement();
  if (!el) return;
  const at = popup.getLngLat();
  const docked = isPhone();
  el.classList.toggle("docked", docked);
  // On a phone the card goes where the sheet's bar is, so the sheet folds to that bar.
  if (docked && !document.body.classList.contains("minimized")) window.dmvPanel?.minimize();
  // The bar and the zoom buttons step aside while the card is up (app.css).
  document.body.classList.toggle("popup-docked", docked);
  box.classList.add("pop-box");
  const fit = () => (docked ? fitDocked(map, popup, box, at) : fitBubble(map, popup, box));
  let frame = 0;
  const later = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(fit); };
  later();
  // Content that loads afterwards (a stop's routes) changes its size.
  const sized = new ResizeObserver(later);
  sized.observe(box);
  // On a phone the card covers the sheet's bar: raising the sheet puts the popup away.
  const sheet = docked ? new MutationObserver(() => {
    if (!document.body.classList.contains("minimized")) popup.remove();
  }) : null;
  sheet?.observe(document.body, { attributes: true, attributeFilter: ["class"] });
  popup.once("close", () => {
    cancelAnimationFrame(frame); sized.disconnect(); sheet?.disconnect();
    if (docked) document.body.classList.remove("popup-docked");
  });
}

// Keep a spot on the map clear of a card laid over it (the departure board): below the
// card on a phone, beside it on a larger screen.
export function keepClear(map, at, cardEl) {
  const card = shown(cardEl);
  if (!map || !card) return;
  const p = map.project(at), margin = 40;
  const hidden = p.x > card.left - margin && p.x < card.right + margin && p.y > card.top - margin && p.y < card.bottom + margin;
  if (!hidden) return;
  const area = freeArea();
  const to = isPhone()
    ? { x: innerWidth / 2, y: (card.bottom + (document.body.classList.contains("minimized") ? innerHeight - 90 : area.bottom)) / 2 }
    : { x: (area.left + card.left) / 2, y: p.y };
  map.panBy([Math.round(p.x - to.x), Math.round(p.y - to.y)], { duration: reduceMotion() ? 0 : 400 });
}
