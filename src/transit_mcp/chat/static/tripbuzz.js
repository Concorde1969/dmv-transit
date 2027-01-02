// When live trip mode buzzes the phone: the stop before getting off, getting off, and the
// "Did you make the train?" question. Each once per ride, even if the rider steps Back.
export const BUZZ = { approaching: [200, 100, 200], alighting: [400, 150, 400], ask: [200] };

// The question and the get-off buzzes are separate: an unanswered question (underground,
// no GPS) mustn't stop the buzz to get off.
export function buzzFor(progress, seen) {
  const kinds = [];
  if (progress.boarding === "unsure") kinds.push(`${progress.boardingLeg ?? progress.leg}:ask`);
  if (progress.phase === "approaching" || progress.phase === "alighting") kinds.push(`${progress.leg}:${progress.phase}`);
  const key = kinds.find((k) => !seen.has(k));
  if (!key) return null;
  seen.add(key);
  return BUZZ[key.split(":")[1]];
}
