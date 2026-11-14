/** The speed of a call, as the agent reads it. Pure. */

/** `240 ms`, or `1.4 s` from a second up. */
export function formatMs(ms: number): string {
  const whole = Math.max(0, Math.round(ms));
  return whole < 1000 ? `${whole} ms` : `${(whole / 1000).toFixed(1)} s`;
}

const SHOWN = 6;

function list(values: readonly number[]): string {
  const shown = values.slice(0, SHOWN).map(formatMs).join(", ");
  return values.length > SHOWN ? `${shown} and ${values.length - SHOWN} more` : shown;
}

/** One line for the end of a locate or goal result: the whole call, and how long the model's answers took. */
export function timingLine(params: { totalMs: number; what: string; modelMs: readonly number[] }): string {
  const { totalMs, what, modelMs } = params;
  const answers = modelMs.length > 0 ? `; ${what}: ${list(modelMs)}` : "";
  return `Took ${formatMs(totalMs)} in all${answers}.`;
}
