/**
 * The `/compact` command echo test.
 *
 * All that survives of this module. The pills it used to export -- a
 * "Compaction requested" chip drawn from this same text match, and a
 * "Compacting the conversation" chip -- were replaced on 2026-09-16 by one
 * `CompactionEpisodeCard` per episode, derived from the durable entries.
 *
 * This predicate decides one thing only: that a `/compact` row is a COMMAND
 * echo rather than something the person said, so it is not rendered as a user
 * bubble. It decides no compaction state -- the request entry the runtime wrote
 * owns that -- and it matches a fixed command token rather than prose, so it is
 * not a guard on any natural language.
 */
export function isCompactionRequestText(text: string): boolean {
  return /^\s*\/compact(?:\s|$)/i.test(text);
}
