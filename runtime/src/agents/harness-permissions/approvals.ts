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
 *
 * Approve-all holds only for `computer` reach (orchestrator's ruling on the security review of `arc/ha-int`
 * 60122f12a3, H3). A session held to its folder on a paired computer refuses what would leave it: every command that
 * asks (a sandboxed command never asks, so one that does wants out of the sandbox), leaving its mode, and an edit,
 * delete or move with no location or one outside its folders. On this instance reach does not apply (decision 17:
 * its container has no sandbox), so no folder is given here for such a session.
 */

import { isWithin } from "../../canon/paths.js";

export type PermissionOptionView = { optionId: string; kind: string };

/**
 * Why a prompt was refused: the session is read-only and the call changes something, the call would leave the folder
 * the session is held to, or the prompt offered no option that allows the one call.
 */
export type ApprovalRefusal = "read-only" | "outside-folder" | "no-allow-option";

export type PermissionDecision =
  | { outcome: "selected"; optionId: string; allowed: true }
  | { outcome: "selected"; optionId: string; allowed: false; refusal: ApprovalRefusal }
  | { outcome: "cancelled"; allowed: false; refusal: ApprovalRefusal };

/** The tool kinds a read-only session never allows. */
const READ_ONLY_REFUSED_KINDS: ReadonlySet<string> = new Set(["edit", "delete", "move", "execute", "switch_mode"]);

/** The kinds a folder session refuses whatever they name: a command that wants out of its sandbox, a mode change. */
const FOLDER_REFUSED_KINDS: ReadonlySet<string> = new Set(["execute", "switch_mode"]);

/** The kinds a folder session allows only inside its folders. */
const FOLDER_WRITE_KINDS: ReadonlySet<string> = new Set(["edit", "delete", "move"]);

/**
 * Whether `file` is one of `roots` or inside one. It is a path on the computer (POSIX; Windows is refused there), so
 * it is compared as written, never through this installation's filesystem, where a link could turn a no into a yes.
 */
function insideFolders(file: string, roots: readonly string[]): boolean {
  if (!file.startsWith("/") || file.includes("\0")) {
    return false;
  }
  return roots.some((root) => root.startsWith("/") && isWithin(root, file, { realpath: false }));
}

/** Whether a folder session refuses the call. */
function leavesFolder(toolKind: string | undefined, locations: readonly string[], roots: readonly string[]): boolean {
  if (toolKind !== undefined && FOLDER_REFUSED_KINDS.has(toolKind)) {
    return true;
  }
  if (toolKind !== undefined && FOLDER_WRITE_KINDS.has(toolKind)) {
    return locations.length === 0 || locations.some((file) => !insideFolders(file, roots));
  }
  return false;
}

/** A refusal of this one call; never the always kind either, which a harness may keep as a rule of its home. */
function rejectOnce(options: readonly PermissionOptionView[], refusal: ApprovalRefusal): PermissionDecision {
  const reject = options.find((option) => option.kind === "reject_once");
  return reject
    ? { outcome: "selected", optionId: reject.optionId, allowed: false, refusal }
    : { outcome: "cancelled", allowed: false, refusal };
}

export function decideHarnessPermission(params: {
  options: readonly PermissionOptionView[];
  toolKind: string | undefined;
  readOnly: boolean;
  /** The folders a session held to its folder may change, on a paired computer; absent: no folder holds it. */
  folders?: readonly string[];
  /** The paths the call names (`toolCall.locations`). */
  locations?: readonly string[];
}): PermissionDecision {
  if (params.readOnly && params.toolKind !== undefined && READ_ONLY_REFUSED_KINDS.has(params.toolKind)) {
    return rejectOnce(params.options, "read-only");
  }
  if (params.folders && leavesFolder(params.toolKind, params.locations ?? [], params.folders)) {
    return rejectOnce(params.options, "outside-folder");
  }
  const allowOnce = params.options.find((option) => option.kind === "allow_once");
  if (allowOnce) {
    return { outcome: "selected", optionId: allowOnce.optionId, allowed: true };
  }
  return rejectOnce(params.options, "no-allow-option");
}
