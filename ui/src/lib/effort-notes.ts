/**
 * The plain line under the effort control for the level it is on: what that
 * level does to the answer, its speed and the operator's limits. It reads the
 * level the control SHOWS (the chat's own, or the draft of a highlighted row),
 * so it moves with the bar however the bar moved.
 */
const LEVEL_NOTES: Record<string, string> = {
  minimal: "Almost no thinking: the quickest answers, lightest on your limits.",
  low: "Thinks briefly: quick and light on your limits, best for simple asks.",
  medium: "A balance of speed and care, right for everyday work.",
  high: "Thinks carefully before it answers: good for hard tasks, and it uses more of your limits.",
  xhigh: "Thinks for longer on hard problems: slower, and it uses your limits faster.",
  max: "Thinks as long as it can: the slowest and most thorough, and it uses your limits fastest.",
  ultra: "The most thinking this model offers: very slow, and it uses your limits fastest.",
  adaptive: "The model decides how long to think on each turn.",
};

/** Used when a level has no line of its own, or the chat's level is not known yet. */
const GENERIC_NOTE = "Higher effort is more thorough, slower, and uses your limits faster.";

export function effortLevelNote(level: string | null): string {
  return (level && LEVEL_NOTES[level]) || GENERIC_NOTE;
}

/**
 * The model's own note from the catalogue. Its sentences about Fast mode, its price among them, go where there is no
 * Fast switch. They stay in the catalogue, which releases that say Fast's cost nowhere else read too.
 */
export function modelEffortNote(note: string | undefined, hasFastSwitch: boolean): string {
  if (!note || hasFastSwitch) return note ?? "";
  return note
    .split(/(?<=[.!?])\s+/)
    .filter((sentence) => !/\bfast mode\b/i.test(sentence))
    .join(" ");
}

/** The line under the Thinking switch: what on and off each mean. */
export function thinkingNote(on: boolean): string {
  return on
    ? "It thinks before it answers: slower, and it uses more of your limits."
    : "It answers straight away, with no thinking step: the quickest, lightest on your limits.";
}
