// The assistant, in the panel's thread: questions answered by Claude from the agencies'
// data (/api/chat). It can also put trips on the map (the "show_trip" event).
import { flightCard } from "/static/flightcard.js";
import { track } from "/static/track.js";
import { announce, append, follow, isEmpty, showIntro, showLatest, thread } from "/static/thread.js";

const $ = (id) => document.getElementById(id);
const svg = (body) => `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
const ICON = {
  go: svg('<path d="M12 21s-7-6.2-7-11a7 7 0 0 1 14 0c0 4.8-7 11-7 11z"/><circle cx="12" cy="10" r="2.5"/>'),
  plan: svg('<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4M8 14h3"/>'),
  ask: svg('<path d="M21 12a8 8 0 0 1-11.5 7.2L4 20l1-4.6A8 8 0 1 1 21 12z"/>'),
  map: svg('<path d="M9 4 3 6v14l6-2 6 2 6-2V4l-6 2-6-2zM9 4v14M15 6v14"/>'),
  gift: svg('<rect x="3" y="8" width="18" height="13" rx="1.5"/><path d="M3 12h18M12 8v13M12 8S10.5 3 8 3.6C5.8 4.2 6.8 8 12 8zM12 8s1.5-5 4-4.4c2.2.6 1.2 4.4-4 4.4z"/>'),
  flight: svg('<path d="M17.8 19.2 16 11l3.5-3.5C21 6 21.5 4 21 3c-1-.5-3 0-4.5 1.5L13 8 4.8 6.2c-.5-.1-.9.1-1.1.5l-.3.5c-.2.5-.1 1 .3 1.3L9 12l-2 3H4l-1 1 3 2 2 3 1-1v-3l3-2 3.5 5.3c.3.4.8.5 1.3.3l.5-.2c.4-.3.6-.7.5-1.2z"/>'),
};

// What the welcome offers: a trip, planning a visit, and the questions people ask most.
const STARTERS = [
  { icon: "go", text: "Take me to the National Mall" },
  { icon: "plan", text: "Plan my visit, day by day", planner: true },
  { icon: "flight", text: "Help me get to my flight on time" },
  { icon: "map", text: "Explore every stop and route on the map", explore: true },
  { icon: "ask", text: "I've never used the Metro. How does it work?" },
  { icon: "ask", text: "How do I pay to ride the bus or the train?" },
  { icon: "ask", text: "Which stations have working elevators right now?" },
];

// Starters for trip planning (signed-in riders).
const PLAN_SUGGESTIONS = [
  "Help me plan my trip to DC",
  "I'm staying near Union Station from Friday to Sunday",
  "Find a good lunch spot near the National Mall",
  "How do I get around on my first day?",
];

const input = $("chatInput"), sendBtn = $("chatSend"), resetBtn = $("resetChat");
// A new conversation each time the page opens (or reloads): the assistant remembers only
// what's on the screen, never an earlier visit's questions.
const sessionId = (crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2));
try { sessionStorage.removeItem("tmcp_sid"); } catch (_) { /* nothing to tidy */ }
let streaming = false;

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function sourceLabel(url) {
  if (/^https?:\/\//.test(url)) return null;
  const m = url.match(/^(\w+):\/\/([^/]+)(?:\/(.*))?$/);
  if (!m) return url;
  const sys = m[1] === "wmata" ? "Metro (WMATA)" : m[1].toUpperCase();
  return `${sys} ${(m[2] || "").replace(/-/g, " ")} data`.replace(/\s+/g, " ").trim();
}

// Minimal, safe Markdown -> HTML for assistant text.
function md(src) {
  const lines = src.replace(/\r\n/g, "\n").split("\n");
  let html = "", list = null;
  const inline = (t) => esc(t)
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>")
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>')
    .replace(/(^|[\s(])((https?:\/\/[^\s)]+))(?=[\s).,]|$)/g, '$1<a href="$2" target="_blank" rel="noopener">$2</a>');
  const closeList = () => { if (list) { html += `</${list}>`; list = null; } };
  for (const raw of lines) {
    const line = raw.trimEnd();
    let m;
    if ((m = line.match(/^(#{1,3})\s+(.*)$/))) { closeList(); html += `<h3>${inline(m[2])}</h3>`; continue; }
    if ((m = line.match(/^\s*[-*]\s+(.*)$/))) { if (list !== "ul") { closeList(); list = "ul"; html += "<ul>"; } html += `<li>${inline(m[1])}</li>`; continue; }
    if ((m = line.match(/^\s*\d+[.)]\s+(.*)$/))) { if (list !== "ol") { closeList(); list = "ol"; html += "<ol>"; } html += `<li>${inline(m[1])}</li>`; continue; }
    if (line === "") { closeList(); continue; }
    closeList(); html += `<p>${inline(line)}</p>`;
  }
  closeList();
  return html || "<p></p>";
}

// A message in the thread. ``more`` continues the assistant's answer after a trip card.
function addMessage(role, { more = false } = {}) {
  const el = document.createElement("div");
  el.className = `msg ${role}${more ? " more" : ""}`;
  el.innerHTML = `${more ? "" : `<div class="who">${role === "user" ? "You" : "Assistant"}</div>`}<div class="bubble"></div>`;
  append(el, { top: role === "user" });
  return el.querySelector(".bubble");
}

function renderTrace(turn) {
  if (!turn.sources.size) return;
  const d = document.createElement("details");
  d.className = "trace";
  d.innerHTML = "<summary>Where this answer comes from</summary>";
  const body = document.createElement("div");
  body.className = "trace-body";
  for (const src of turn.sources.values()) {
    const row = document.createElement("div");
    row.className = "src";
    const friendly = sourceLabel(src.url);
    row.innerHTML = friendly ? esc(friendly)
      : `<a href="${esc(src.url)}" target="_blank" rel="noopener">${esc(src.url.replace(/^https?:\/\//, ""))}</a>`;
    body.appendChild(row);
  }
  d.appendChild(body);
  append(d);
}

// What the assistant is doing while the rider waits, by lookup.
const LOOKING = {
  get_metro_route: "Checking the Metro schedule…",
  plan_trip: "Finding trips…", show_trip: "Finding trips…",
  plan_connection: "Checking connections…", transfers_at: "Checking connections…",
  get_route: "Looking up the route…", find_stops_near: "Finding nearby stops…",
  get_service_alerts: "Checking service alerts…", get_rider_reports: "Checking rider reports…",
  get_elevator_escalator_status: "Checking elevators and escalators…",
  get_station_info: "Looking up the station…",
  show_departure_board: "Checking the departure board…",
  get_platform_guide: "Finding the best car to ride in…",
  get_fare: "Looking up fares…", how_to_pay: "Looking up fares…",
  estimate_trip_cost: "Adding up the cost…",
  geocode_address: "Finding the place…", find_places: "Finding places…",
  find_parking: "Checking parking…", find_events: "Checking events…",
  search_transit_info: "Reading the agency's pages…", get_guide: "Reading the guide…",
  get_to_flight: "Checking the flight…", track_flight: "Checking the flight…",
  directions_for_day: "Working out the day's directions…",
};

async function send(text) {
  text = (text || "").trim();
  if (streaming || !text) return;
  // Typed by the rider (rather than a suggestion tapped): the cursor stays in the chat box
  // afterwards. On a phone a suggestion shouldn't bring up the keyboard.
  const typed = document.activeElement === input || !matchMedia("(max-width: 720px)").matches;
  streaming = true; sendBtn.disabled = true;
  input.value = ""; autosize();
  window.dmvPanel?.expand();
  addMessage("user").textContent = text;
  let bubble = addMessage("assistant");
  const thinking = document.createElement("div");
  thinking.className = "thinking"; thinking.textContent = "Looking that up…";
  append(thinking);
  let answer = "";
  const turn = { sources: new Map() };
  const clearThinking = () => thinking.remove();
  try {
    const resp = await fetch("/api/chat", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session_id: sessionId, message: text, screen: window.dmvTrip?.screen() || null }),
    });
    const reader = resp.body.getReader();
    const dec = new TextDecoder();
    let buf = "", done = false;
    while (!done) {
      const { value, done: rdone } = await reader.read();
      if (rdone) break;
      buf += dec.decode(value, { stream: true });
      const parts = buf.split("\n\n");
      buf = parts.pop();
      for (const part of parts) {
        const line = part.split("\n").find((l) => l.startsWith("data:"));
        if (!line) continue;
        let evt;
        try { evt = JSON.parse(line.slice(5).trim()); } catch (_) { continue; }
        if (evt.type === "text") {
          answer += evt.text;
          if (answer.trim()) clearThinking();
          bubble.innerHTML = md(answer); follow();
        } else if (evt.type === "tool_call") {
          // While the rider waits: what's being looked up, under the answer so far.
          thinking.textContent = LOOKING[evt.name] || "Looking that up…";
          if (!thinking.isConnected) { append(thinking); follow(); }
        } else if (evt.type === "tool_result") {
          for (const s of evt.sources || []) if (s.url) turn.sources.set(s.url, s);
        } else if (evt.type === "show_trip") {
          // The trip card goes here in the thread; the rest of the answer follows it.
          if (!answer.trim()) bubble.closest(".msg").remove();
          window.dmvTrip?.show(evt);
          bubble = addMessage("assistant", { more: true }); answer = "";
          append(thinking);
        } else if (evt.type === "show_board") {
          // A station's departure board, on the map; on a phone the sheet steps down so
          // it shows above it.
          window.dmvPanel?.lower();
          window.dmvBoard?.open({ station: evt.station, name: evt.name, lat: evt.lat, lon: evt.lon, from: "chat" });
        } else if (evt.type === "flight") {
          // A flight card (track_flight / get_to_flight), with the answer after it.
          if (!answer.trim()) bubble.closest(".msg").remove();
          append(flightCard(evt));
          bubble = addMessage("assistant", { more: true }); answer = "";
          append(thinking);
        } else if (evt.type === "account_changed") {
          window.dmvAccount?.refresh();
        } else if (evt.type === "error") {
          clearThinking();
          const box = document.createElement("div");
          box.className = "chat-error"; box.textContent = evt.message;
          bubble.appendChild(box);
        } else if (evt.type === "done") { done = true; }
      }
    }
  } catch (_) {
    bubble.innerHTML = '<div class="chat-error">Couldn\'t reach the assistant. Check your connection and try again.</div>';
  }
  clearThinking();
  const msg = bubble.closest(".msg");
  if (!answer && !bubble.querySelector(".chat-error")) {
    if (msg.classList.contains("more")) msg.remove();
    else bubble.innerHTML = "<p>No answer came back. Try asking about a specific place, station, or route.</p>";
  }
  renderTrace(turn);
  announce("The assistant answered.");
  streaming = false; sendBtn.disabled = false;
  if (typed && document.activeElement !== input) {
    quietFocus = true; input.focus({ preventScroll: true });
    setTimeout(() => { quietFocus = false; }, 0);
  }
}

function autosize() {
  input.style.height = "auto";
  input.style.height = Math.min(input.scrollHeight, 160) + "px";
}

// A note from the site itself (not the assistant's model): the planner's welcome, About.
// The panel opens (tall on a phone) and the note is brought into view.
function localNote(html) {
  const el = document.createElement("div");
  el.className = "msg assistant note";
  el.innerHTML = `<div class="who">Assistant</div><div class="bubble">${html}</div>`;
  window.dmvPanel?.expand();
  return append(el, { top: true });
}

function chipButton(text, onClick, icon = "") {
  const c = document.createElement("button");
  c.className = "chip"; c.type = "button";
  c.innerHTML = `${icon}<span>${esc(text)}</span>`;
  c.addEventListener("click", onClick);
  return c;
}

function focusComposer() {
  window.dmvPanel?.expand();
  setTimeout(() => input.focus(), 50);
}

// Typing to the assistant on a phone: the panel goes full-screen (app.js decides, the
// same way as for the search fields), and the newest exchange is shown once.
let quietFocus = false;
window.addEventListener("dmv:fullscreen", (e) => {
  if (e.detail.on && document.activeElement === input && !quietFocus && !isEmpty()) showLatest();
});
// Send keeps the cursor (and the keyboard) in the chat box, as messaging apps do.
sendBtn.addEventListener("pointerdown", (e) => e.preventDefault());

input.addEventListener("input", autosize);
input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(input.value); }
});
sendBtn.addEventListener("click", () => send(input.value));

// "Start over": a new conversation, and the trip leaves the map too.
resetBtn.addEventListener("click", async () => {
  try {
    await fetch("/api/reset", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session_id: sessionId }) });
  } catch (_) {}
  window.dmvTrip?.clear({ focus: false });
  thread.querySelectorAll(".msg, details.trace, .thinking, .trip-block").forEach((n) => n.remove());
  if (isEmpty()) showIntro();
  track("conversation_reset");
  input.focus();
});
// Once a conversation starts, the panel keeps the fine print to one line.
function syncStarted() {
  resetBtn.hidden = isEmpty();
  $("panel").classList.toggle("started", !isEmpty());
}
window.addEventListener("dmv:thread", syncStarted);
syncStarted();   // a trip from a shared link may already be in the thread

$("aerolinkPlug").addEventListener("click", () => track("aerolink_clicked"));

const chips = $("chips");
for (const s of STARTERS) {
  chips.appendChild(chipButton(s.text, () => {
    track("starter_used", { detail: { kind: s.icon } });
    if (s.planner) planner();
    else if (s.explore) window.dmvExplore?.open();
    else send(s.text);
  }, ICON[s.icon]));
}

// In season, a second suggestion: the holiday markets open in the next few days
// (/api/events, from planning/events.toml). Weekends ask about the weekend.
fetch("/api/events").then((r) => (r.ok ? r.json() : null)).then((d) => {
  const soon = (d?.events || []).filter((e) => {
    const days = (Date.parse(e.next_open.date) - Date.parse(d.today)) / 864e5;
    return days >= 0 && days <= 7;
  });
  if (!soon.length) return;
  const weekend = [0, 5, 6].includes(new Date(`${d.today}T12:00`).getDay());
  const text = weekend ? "Which holiday markets are open this weekend?" : "Which holiday markets are open this week?";
  const chip = chipButton(text, () => { track("starter_used", { detail: { kind: "events" } }); send(text); }, ICON.gift);
  chips.insertBefore(chip, chips.children[1] || null);
}).catch(() => {});

// "Plan my visit": signed-in riders get the planner's starters; others sign in first.
function planner() {
  track("planner_opened", { detail: { signed_in: Boolean(window.dmvAccount?.signedIn()) } });
  if (!window.dmvAccount?.signedIn()) { window.dmvAccount?.open("signin", { reason: "plan" }); return; }
  const note = localNote(`<p><strong>Let's plan your trip.</strong> Tell me where you're
    staying, which days you're here and what you'd like to do. I'll find places to eat and
    visit (from Google Maps), keep your plan day by day, and walk you through getting
    around.</p><div class="starters"></div>`);
  const box = note.querySelector(".starters");
  for (const s of PLAN_SUGGESTIONS) box.appendChild(chipButton(s, () => send(s)));
  focusComposer();
}

window.dmvChat = {
  ask(text) { send(text); },
  planner,
  about() {
    track("about_opened");
    localNote($("aboutTemplate").innerHTML);
  },
  close() {},
};
