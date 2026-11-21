/**
 * What an agent may not widen when it makes or changes a harness agent: the
 * operator's own settings (harness agents plan, decisions 13, 16 and 18).
 *
 * - The machine it runs on: only the operator sets it; an agent keeps the one
 *   the operator set.
 * - `computer` reach, which runs the harness with the sandbox off: only the
 *   operator sets it; an agent keeps it when the operator set it.
 * - Read-only: an agent may turn it on, never off.
 * - An MCP server that needs a secret (`mcp-servers.ts`): only the operator
 *   gives one.
 *
 * Asked by the harness block's parser (`agent-harness/creation.ts`) at the
 * points it refuses, and by a change (`agent-harness/update.ts`) for the
 * servers it adds, so a creation and a change never disagree. Pure.
 *
 * Which change ends the agent's open sessions, since it takes something from
 * them (`harnessChangeTightens`, asked by `agent-harness/update.ts`).
 */

import type { AgentHarnessRow } from "../agent-harness/store.js";

/** A refusal as the creation and change answer it: a code and a sentence. */
export type HarnessPermissionRefusal = { ok: false; error: string; message: string };

/** One setting as it was and as the block would make it. */
export type HarnessSettingChange =
  | { field: "machine"; before: string | null; after: string | null }
  | { field: "reach"; before: string | undefined; after: string }
  | { field: "readOnly"; before: boolean | undefined; after: boolean }
  | { field: "mcpServer"; name: string; operatorOnly: boolean };

const refuse = (error: string, message: string): HarnessPermissionRefusal => ({ ok: false, error, message });

/** The refusal for an agent widening what the operator set, or null when the change is the editor's to make. */
export function harnessSettingRefusal(
  editor: { kind: "operator" | "agent" },
  change: HarnessSettingChange,
): HarnessPermissionRefusal | null {
  if (editor.kind !== "agent") {
    return null;
  }
  switch (change.field) {
    case "machine":
      return change.after === change.before
        ? null
        : refuse(
            "harness_machine_operator",
            "Only the operator sets the computer a harness agent runs on, on the agent's page. Leave machine out and ask the operator.",
          );
    case "reach":
      return change.after === "computer" && change.before !== "computer"
        ? refuse(
            "harness_reach_operator",
            "computer reach runs the harness with the sandbox off, and only the operator sets it, on the agent's page. Keep folder reach (the default) and ask the operator.",
          )
        : null;
    case "readOnly":
      return !change.after && change.before === true
        ? refuse(
            "harness_read_only_operator",
            "This agent was made read-only, and only the operator lets it write again, on the agent's page.",
          )
        : null;
    case "mcpServer":
      return change.operatorOnly
        ? refuse(
            "harness_mcp_server_operator",
            `The MCP server '${change.name}' needs a secret, so only the operator gives it to an agent, on the agent's page.`,
          )
        : null;
  }
}

/** The settings of a harness agent's row a tightening is read from. */
type HarnessRowSettings = Pick<AgentHarnessRow, "readOnly" | "reach" | "machine" | "account" | "models" | "mcpServers">;

/** Pure. Whether an allowed-models list now leaves out a model the agent could use before (an empty list is any). */
function narrowsModels(before: readonly string[], after: readonly string[]): boolean {
  return after.length > 0 && (before.length === 0 || before.some((model) => !after.includes(model)));
}

/**
 * Pure. Whether a change takes something from the agent's open sessions:
 * read-only turned on, computer reach dropped, its machine changed, its
 * account changed (a session holds the one it opened on), a model it may use
 * taken away, a server taken away. Such a change ends them, so they reopen
 * with it (the orchestrator's ruling on the security review of `arc/ha-int`
 * 60122f12a3, M8; the account and models by the review of lane G, L6); a
 * session would otherwise keep running as it was until the gateway restarts.
 */
export function harnessChangeTightens(before: HarnessRowSettings, after: HarnessRowSettings): boolean {
  return (
    (!before.readOnly && after.readOnly) ||
    (before.reach === "computer" && after.reach !== "computer") ||
    before.machine !== after.machine ||
    before.account !== after.account ||
    narrowsModels(before.models, after.models) ||
    before.mcpServers.some((name) => !after.mcpServers.includes(name))
  );
}
