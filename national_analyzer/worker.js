// Loads the trip tables once, then answers one route at a time.
import { unpack, estimate, compare } from "./model.js";
let D = null, latest = 0;
async function table(name) {
  const r = await fetch(`data/${name}.bin.gz`);
  if (!r.ok) throw new Error(`${name}: ${r.status}`);
  let raw = await r.arrayBuffer();
  if (new Uint8Array(raw, 0, 2)[0] === 0x1f && new Uint8Array(raw, 0, 2)[1] === 0x8b) raw = await new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
  postMessage({ loaded: name });
  return raw;
}
onmessage = async ({ data: q }) => {
  try {
    if (q.init) { const [a, b, c] = await Promise.all(["pairs", "reach", "ratio"].map(table)); D = unpack(q.init, a, b, c); postMessage({ ready: true, ratio: c }); return; }
    const result = estimate(D, q.stops, q.weekly, q.kind, q.fare);
    postMessage({ job: q.job, result: { ...result, ends: compare(D, q.stops) } });
    // then the same route at other fares, giving way to a newer request between runs
    latest = q.job; const rows = [];
    for (const r of [0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3]) {
      await new Promise((done) => setTimeout(done, 0));
      if (latest !== q.job) return;
      const e = r === q.fare ? result : estimate(D, q.stops, q.weekly, q.kind, r);
      rows.push({ r, fare: e.fare, riders: e.riders, revenue: e.revenue, air: e.src[2], load: e.load });
    }
    postMessage({ job: q.job, prices: rows });
  } catch (e) { postMessage({ error: e.message || String(e) }); }
};
