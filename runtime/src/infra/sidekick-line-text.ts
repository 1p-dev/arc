/**
 * Text a computer wrote about itself, made safe to sit inside the standing
 * line (`[Sidekick on <computer> ...]`, `sidekick-node-prompt.ts`).
 *
 * The line is prompt text the model reads as the runtime's own, and every word
 * between its brackets that came from a computer (its name, its machine, the
 * folders it granted) is a place to forge it: a name that closes the bracket
 * and opens one of its own reads as a second standing line. So the value is
 * one line, stripped of what could do that, and capped.
 *
 * Control characters and the line and paragraph separators become a space.
 * Format characters (the bidirectional marks that reorder what is read, the
 * zero-width ones) and square brackets are dropped. `normalizeDeviceHardware`
 * already strips the control and format characters of the machine phrase at the
 * connect frame; this is the second guard, at the point of use, because this is
 * prompt prefix.
 */
export function oneLine(value: string | undefined, maxChars: number): string {
  const collapsed = (value ?? "")
    .replace(/[\p{Cc}\u2028\u2029]+/gu, " ")
    .replace(/[\p{Cf}[\]]+/gu, "")
    .replace(/\s{2,}/g, " ")
    .trim();
  return collapsed.length > maxChars ? collapsed.slice(0, maxChars).trimEnd() : collapsed;
}
