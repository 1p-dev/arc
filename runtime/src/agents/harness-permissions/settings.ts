/**
 * What an agent may not widen when it makes or changes a harness agent: the
 * operator's own settings (harness agents plan, decisions 13, 16 and 18, and
 * Frank's ruling of 21 Nov 2026 on what a harness agent may change).
 *
 * - The machine it runs on: only the operator sets it; an agent keeps the one
 *   the operator set.
 * - What it may change, nothing, its folder or anything (`harnessScopeVerdict`):
 *   narrowing is anyone's; an agent never lets a read-only one write again; on
 *   this installation an agent may widen its folder to anything, since the
 *   container is the real limit there; on a computer paired through Sidekick
 *   that widening runs the harness with its sandbox off on somebody's own
 *   machine, so it waits for the operator's yes on a card.
 * - An MCP server that needs a secret (`mcp-servers.ts`): only the operator
 *   gives one.
 *
 * Asked by the harness block's parser (`agent-harness/creation.ts`) at the
 * points it refuses, and by a change (`agent-harness/update.ts`) for the
 * servers it adds and the card it raises, so a creation and a change never
 * disagree. Pure.
 *
 * Which change ends the agent's open sessions, since it takes something from
 * them (`harnessChangeTightens`, asked by `agent-harness/update.ts`).
 */

import { type HarnessChangeScope, harnessScopeRank, scopeOf } from "../agent-harness/scope.js";
import type { AgentHarnessRow } from "../agent-harness/store.js";

/** A refusal as the creation and change answer it: a code and a sentence. */
export type HarnessPermissionRefusal = { ok: false; error: string; message: string };

/** One setting as it was and as the block would make it. */
export type HarnessSettingChange =
  | { field: "machine"; before: string | null; after: string | null }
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
    case "mcpServer":
      return change.operatorOnly
        ? refuse(
            "harness_mcp_server_operator",
            `The MCP server '${change.name}' needs a secret, so only the operator gives it to an agent, on the agent's page.`,
          )
        : null;
  }
}

/**
 * Whether an editor may set what a harness agent may change: `allow`, `ask`
 * (the operator's yes on a card first: `agent-harness/update.ts` raises it and
 * writes nothing meanwhile) or `refuse`. `machine` is where the agent runs
 * once the change is made (null for this installation); `before` is its scope
 * now, the default's (folder) for a creation.
 *
 * | editor   | change                         | here (machine null) | paired computer |
 * | -------- | ------------------------------ | ------------------- | --------------- |
 * | operator | any                            | allow               | allow           |
 * | anyone   | the same, or narrower          | allow               | allow           |
 * | agent    | nothing to folder or anything  | refuse              | refuse          |
 * | agent    | folder to anything             | allow               | ask             |
 */
export type HarnessScopeVerdict =
  | { verdict: "allow" }
  | { verdict: "ask" }
  | ({ verdict: "refuse" } & HarnessPermissionRefusal);

export function harnessScopeVerdict(
  editor: { kind: "operator" | "agent" },
  change: { machine: string | null; before: HarnessChangeScope; after: HarnessChangeScope },
): HarnessScopeVerdict {
  if (editor.kind !== "agent" || harnessScopeRank(change.after) <= harnessScopeRank(change.before)) {
    return { verdict: "allow" };
  }
  if (change.before === "nothing") {
    return {
      verdict: "refuse",
      ...refuse(
        "harness_read_only_operator",
        "This agent was made read-only, and only the operator lets it change anything again, on the agent's page.",
      ),
    };
  }
  return change.machine === null ? { verdict: "allow" } : { verdict: "ask" };
}

/** The settings of a harness agent's row a tightening is read from. */
type HarnessRowSettings = Pick<
  AgentHarnessRow,
  "readOnly" | "reach" | "machine" | "routingProfile" | "models" | "mcpServers"
>;

/** Pure. Whether an allowed-models list now leaves out a model the agent could use before (an empty list is any). */
function narrowsModels(before: readonly string[], after: readonly string[]): boolean {
  return after.length > 0 && (before.length === 0 || before.some((model) => !after.includes(model)));
}

/**
 * Pure. Whether a change takes something from the agent's open sessions: what
 * it may change narrowed (anything to its folder, or either to nothing), computer
 * reach dropped (an older row's read-only computer reach, written back as
 * nothing's columns, starts its sessions sandboxed again), its machine changed,
 * its routing profile changed (a session holds the one it opened on, and the
 * providers it reaches with it), a model it may use taken away, a server taken
 * away. Such a change ends them, so they reopen with it (the orchestrator's
 * ruling on the security review of `arc/ha-int` 60122f12a3, M8; the account,
 * now the profile, and models by the review of lane G, L6); a
 * session would otherwise keep running as it was until the gateway restarts.
 */
export function harnessChangeTightens(before: HarnessRowSettings, after: HarnessRowSettings): boolean {
  return (
    harnessScopeRank(scopeOf(after)) < harnessScopeRank(scopeOf(before)) ||
    (before.reach === "computer" && after.reach !== "computer") ||
    before.machine !== after.machine ||
    (before.routingProfile ?? null) !== (after.routingProfile ?? null) ||
    narrowsModels(before.models, after.models) ||
    before.mcpServers.some((name) => !after.mcpServers.includes(name))
  );
}
