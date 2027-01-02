// When live trip mode buzzes the phone: the stop before getting off, getting off, and the
// "Did you make the train?" question. Each once per ride, even if the rider steps Back.
export const BUZZ = { approaching: [200, 100, 200], alighting: [400, 150, 400], ask: [200] };

export function buzzFor(progress, seen) {
  const kind = progress.boarding === "unsure" ? "ask"
    : progress.phase === "approaching" || progress.phase === "alighting" ? progress.phase : null;
  if (!kind || seen.has(`${progress.leg}:${kind}`)) return null;
  seen.add(`${progress.leg}:${kind}`);
  return BUZZ[kind];
}
