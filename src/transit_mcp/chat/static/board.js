// Departure boards for Metrorail stations: a card on the map with the trains leaving each
// platform soon (line, destination, minutes), from /api/board (planning/board.py: WMATA's
// timetable with live times from its train feed). Opened from a station's popup in
// Explore, or by the assistant (chat.js, the "show_board" event). While it's open it
// counts down every 10 s and asks for fresh times every 30 s.

import { keepClear } from "/static/popups.js";
import { track } from "/static/track.js";

const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const clock = (epoch) => new Date(epoch * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const REFRESH_MS = 30_000, TICK_MS = 10_000;

let open = null;   // { card, station, data, timers, opener }

function close() {
  if (!open) return;
  clearInterval(open.refresh); clearInterval(open.tick);
  open.card.remove();
  const back = open.opener;
  open = null;
  if (back?.isConnected) back.focus();
}

function minutes(d, now) {
  if (d.cancelled) return "Cancelled";
  const s = d.expected - now;
  if (s < 60) return "Now";
  if (s < 3600) return `${Math.round(s / 60)} min`;
  return clock(d.expected);
}

function rowHtml(d, now) {
  const kind = d.cancelled ? "" : d.live ? "Live" : "Scheduled";
  return `<li class="board-row${d.cancelled ? " cancelled" : ""}">
    <span class="board-line" style="background:${esc(d.color)};color:${esc(d.text)}" aria-hidden="true">${esc(d.letter || d.line.slice(0, 1))}</span>
    <span class="board-dest"><strong>${esc(d.dest)}</strong><small>${esc(d.line)} Line${kind ? ` · ${kind}` : ""}</small></span>
    <span class="board-min" data-exp="${d.expected}">${esc(minutes(d, now))}</span>
  </li>`;
}

function render() {
  const { card, data } = open;
  const body = card.querySelector(".board-body");
  const now = Date.now() / 1000;
  const many = data.platforms.length > 1;
  body.innerHTML = data.platforms.map((p) => {
    const deps = p.departures.filter((d) => d.expected >= now - 30);
    const head = many ? `<h3 class="board-plat">${esc(p.label)}</h3>` : "";
    if (!deps.length) return `${head}<p class="board-note">No more trains from this platform today.</p>`;
    const note = p.later ? `<p class="board-note">No trains in the next hour. The next one leaves at ${esc(clock(deps[0].expected))}.</p>` : "";
    return `${head}${note}<ol class="board-list">${deps.map((d) => rowHtml(d, now)).join("")}</ol>`;
  }).join("");
  card.querySelector(".board-sub").textContent = `Departures, updated ${clock(data.now)}`;
}

function tick() {
  if (!open?.data) return;
  const now = Date.now() / 1000;
  // A train that has left: draw the board again without it.
  if ([...open.card.querySelectorAll(".board-min")].some((el) => Number(el.dataset.exp) < now - 30)) return render();
  for (const el of open.card.querySelectorAll(".board-min")) {
    const d = { expected: Number(el.dataset.exp), cancelled: el.closest(".cancelled") != null };
    el.textContent = minutes(d, now);
  }
}

async function load(mine) {
  if (document.hidden) return;
  try {
    const r = await fetch(`/api/board?station=${encodeURIComponent(mine.station)}`);
    const d = await r.json();
    if (open !== mine) return;
    if (!r.ok) throw new Error(d.message || "");
    mine.data = d;
    render();
  } catch (e) {
    if (open !== mine || mine.data) return;    // keep the last board on a failed refresh
    mine.card.querySelector(".board-body").innerHTML =
      `<p class="board-note">${esc(e.message || "The departure board couldn't load. Check your connection and try again.")}</p>`;
  }
}

function openBoard({ station, name, lat, lon, from = "explore", opener = null }) {
  const map = window.dmvMap;
  if (!map || !/^STN_/.test(station || "")) return;
  close();
  window.dmvStation3d?.close();
  track("board_opened", { detail: { from } });
  const card = document.createElement("section");
  card.className = "board-card";
  card.setAttribute("aria-label", `Departures at ${name || "this station"}`);
  const code3d = window.dmvStation3d?.codeFor?.(station);
  card.innerHTML = `<div class="board-head">
      <div><h2>${esc(name || "Metro station")}</h2><p class="board-sub" aria-live="polite">Loading departures…</p></div>
      <button class="board-close" type="button" aria-label="Close the departure board">×</button>
    </div>
    <div class="board-body"></div>
    ${code3d ? `<button class="link-btn board-3d" type="button">See this station in 3D</button>` : ""}
    <p class="board-fine">Trains from WMATA's timetable, with live times from its train feed where marked Live (via Transitland). Unofficial.</p>`;
  map.getContainer().appendChild(card);
  const mine = { card, station, data: null, opener };
  open = mine;
  card.querySelector(".board-close").addEventListener("click", close);
  card.querySelector(".board-3d")?.addEventListener("click", () => {
    close();
    window.dmvStation3d?.open({ end: "explore", at: { code: code3d } });
  });
  mine.refresh = setInterval(() => load(mine), REFRESH_MS);
  mine.tick = setInterval(tick, TICK_MS);
  load(mine);
  // Asked for in the chat or search: bring the station into view, once the phone sheet
  // has finished changing height (app.css: .28 s). The map's padding follows the sheet,
  // and setting it stops a camera move in progress.
  // Opened from the station's popup it is in view already: keep it from under the board.
  if (lat != null && lon != null) {
    setTimeout(() => {
      if (open !== mine) return;
      const inView = map.getBounds().contains([lon, lat]) && map.getZoom() >= 13;
      if (from === "explore" || inView) keepClear(map, [lon, lat], card);
      else {
        map.easeTo({ center: [lon, lat], zoom: 15, duration: matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 1200 });
        map.once("moveend", () => { if (open === mine) keepClear(map, [lon, lat], card); });
      }
    }, 400);
  }
  if (from === "explore") card.querySelector(".board-close").focus({ preventScroll: true });
}

document.addEventListener("visibilitychange", () => { if (!document.hidden && open) load(open); });
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && open && open.card.contains(document.activeElement)) close();
});
addEventListener("dmvstation3d", (e) => { if (e.detail?.open) close(); });   // the 3D guide took over

window.dmvBoard = { open: openBoard, close, isOpen: () => !!open };
