import type { StopReason } from "@earendil-works/pi-ai";

/**
 * The runtime's stop-reason vocabulary, restated so that a change to it upstream
 * is a build error here rather than a silent change in behaviour (#565).
 *
 * The run meta's `stopReason` is a free `string`, and the value that reaches it
 * from the model is pi-ai's `AssistantMessage.stopReason`, which is a CLOSED
 * union. That boundary used to be crossed with `as string | undefined`, which is
 * the one place a widening cast costs something real: everything downstream
 * matches on particular literals, so if pi-ai renames a member or adds one, the
 * cast lets the new vocabulary through and the matches quietly stop matching.
 * Nothing fails to compile and nothing fails a test; the behaviour just changes.
 *
 * Restating the union makes that a red build. `satisfies` fails if a member is
 * added, because a key would be missing, and fails if one is renamed or removed,
 * because a key would be surplus. The mapping is deliberately the identity: this
 * exists to be checked, not to translate.
 *
 * Worth knowing while reading downstream code: the runtime's word for a
 * tool-call stop is `toolUse`, NOT `tool_calls`. The shipped runtime translates
 * the wire literal away before it gets here (`case "tool_calls": return {
 * stopReason: "toolUse" }` in dist/api/openai-completions.js, and the same in
 * mistral-conversations.js), which is why `tool_calls` on the meta can only come
 * from this repository's own client-tool branch.
 */
const RUNTIME_STOP_REASONS = {
  stop: "stop",
  length: "length",
  toolUse: "toolUse",
  error: "error",
  aborted: "aborted",
} as const satisfies Record<StopReason, string>;

/** The model's own stop reason, passed through with its vocabulary asserted. */
export function passthroughStopReason(stopReason: StopReason | undefined): string | undefined {
  return stopReason ? RUNTIME_STOP_REASONS[stopReason] : undefined;
}
