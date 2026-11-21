/**
 * How Arc answers a harness's own approval prompt (`session/request_permission`). Pure.
 *
 * Approve everything for now (plan `harness-agents`, decision 19; an "ask" option that sends the prompt to the
 * starter as a decision card comes later), and always with the option that allows this one call: never the "always"
 * kind. Codex's always-allow is an exec-policy amendment it writes into its home's rules, which every later session
 * on that home then shares (lane F, 21 Nov 2026: it wrote `prefix_rule(..., decision="allow")` into
 * `rules/default.rules`). A prompt that offers no allow-once option is rejected once, which the harness reads as a
 * refusal of that one call. Core's `resolvePermissionRequest` (`acp/client.ts`) serves the interactive CLI client: it
 * asks a terminal and prefers the always kind, so it is not used here.
 *
 * A read-only session refuses the calls that change something: an edit, a command, and leaving its read-only mode
 * (`switch_mode`). Under approve-all neither Claude Code's `plan` mode nor Codex's `read-only` sandbox held a write
 * back (lane F, surprise 4), so the refusal here is a wall of its own beside whatever the harness's definition
 * removes.
 */

export type PermissionOptionView = { optionId: string; kind: string };

export type PermissionDecision =
  | { outcome: "selected"; optionId: string; allowed: boolean }
  | { outcome: "cancelled"; allowed: false };

/** The tool kinds a read-only session never allows. */
const READ_ONLY_REFUSED_KINDS: ReadonlySet<string> = new Set(["edit", "delete", "move", "execute", "switch_mode"]);

/** A refusal of this one call; never the always kind either, which a harness may keep as a rule of its home. */
function rejectOnce(options: readonly PermissionOptionView[]): PermissionDecision {
  const reject = options.find((option) => option.kind === "reject_once");
  return reject
    ? { outcome: "selected", optionId: reject.optionId, allowed: false }
    : { outcome: "cancelled", allowed: false };
}

export function decideHarnessPermission(params: {
  options: readonly PermissionOptionView[];
  toolKind: string | undefined;
  readOnly: boolean;
}): PermissionDecision {
  if (params.readOnly && params.toolKind !== undefined && READ_ONLY_REFUSED_KINDS.has(params.toolKind)) {
    return rejectOnce(params.options);
  }
  const allowOnce = params.options.find((option) => option.kind === "allow_once");
  if (allowOnce) {
    return { outcome: "selected", optionId: allowOnce.optionId, allowed: true };
  }
  return rejectOnce(params.options);
}
