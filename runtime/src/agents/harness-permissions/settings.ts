/**
 * What an agent confirms, rather than being refused, when it makes or changes a harness agent (A-1127-07; Frank,
 * 27 Nov 2026 00:59;
 * 01:00, "yes, other agents too"). A trusted agent's call that would do one of these is answered `confirm_required`
 * with a one-time token (`confirm.ts`, `agents/confirm/`), and the same call with the token and a reason goes ahead:
 *
 * - The machine it runs on.
 * - What it may change (`harnessScopeVerdict`): letting a read-only one write again; and, on a computer paired
 *   through Sidekick, widening its folder to anything, which runs the harness with its sandbox off on that computer
 *   (it waited for the operator's yes on a card before). On this installation that widening is anyone's, since the
 *   container is the real limit there, and narrowing is always anyone's.
 * - The home its own sign-in's CLI runs in on its paired computer (`signInHome`): which Google account, quota
 *   and conversations it uses there.
 * - An MCP server that needs a secret (`mcp-servers.ts`): the secret itself is still the operator's to set, in the
 *   Vault; giving the server it is set on is confirmed.
 *
 * Who may confirm is one predicate (`agentConfirmsHarnessSettings`): an agent past the creator's gates
 * (`harnessCreatorRefusal`: never a sandboxed or jailed session, never a turn from outside this installation), in a
 * call that can confirm. Every other agent's call is refused as before.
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
  | { field: "mcpServer"; name: string; operatorOnly: boolean }
  | { field: "signInHome"; before: string | null; after: string | null };

const refuse = (error: string, message: string): HarnessPermissionRefusal => ({ ok: false, error, message });

/** An editor as the settings rules read it: the operator, or an agent, with its call's confirm when it has one. */
type SettingsEditor = { kind: "operator" } | { kind: "agent"; confirm?: { items: string[] } };

/**
 * Whether this agent confirms the settings here rather than being refused: any agent the creator's gates let make or
 * change a harness agent, in a call that can confirm. The one place to narrow it (to the main agent, say).
 */
export function agentConfirmsHarnessSettings(editor: SettingsEditor): boolean {
  return editor.kind === "agent" && editor.confirm !== undefined;
}

/** True when the editor confirms `item` (noted for its call's confirm), false when it is refused. */
function confirmed(editor: SettingsEditor, item: string): boolean {
  if (editor.kind !== "agent" || !agentConfirmsHarnessSettings(editor)) {
    return false;
  }
  editor.confirm?.items.push(item);
  return true;
}

function machineLabel(machine: string | null): string {
  return machine === null ? "this installation" : machine;
}

function homeLabel(home: string | null): string {
  return home === null ? "the account's own home" : `~/${home}`;
}

/** The refusal for an agent widening what the operator set, or null when the change is the editor's to make. */
export function harnessSettingRefusal(
  editor: SettingsEditor,
  change: HarnessSettingChange,
): HarnessPermissionRefusal | null {
  if (editor.kind !== "agent") {
    return null;
  }
  switch (change.field) {
    case "machine":
      return change.after === change.before ||
        confirmed(editor, `move it from ${machineLabel(change.before)} to ${machineLabel(change.after)}`)
        ? null
        : refuse(
            "harness_machine_operator",
            "The operator sets the computer a harness agent runs on (on the agent's page), or an agent sets it by confirming its own call. This call cannot confirm; leave machine out or ask the operator.",
          );
    case "signInHome":
      return change.after === change.before ||
        confirmed(
          editor,
          `start its own sign-in's CLI in ${homeLabel(change.after)} instead of ${homeLabel(change.before)}`,
        )
        ? null
        : refuse(
            "harness_sign_in_home_operator",
            "Only the operator sets which home a harness agent's own sign-in runs in, on the agent's page. Leave signInHome out and ask the operator.",
          );
    case "mcpServer":
      return change.operatorOnly &&
        !confirmed(editor, `give it the MCP server '${change.name}', which uses a secret the operator set`)
        ? refuse(
            "harness_mcp_server_operator",
            `The MCP server '${change.name}' needs a secret, so only the operator gives it to an agent, on the agent's page.`,
          )
        : null;
  }
}

/**
 * Whether an editor may set what a harness agent may change: `allow` or `refuse`. `machine` is where the agent runs
 * once the change is made (null for this installation); `before` is its scope now, the default's (folder) for a
 * creation. "confirm" below is an agent that confirms (`agentConfirmsHarnessSettings`): allowed, and noted for its
 * call's confirm; any other agent is refused there.
 *
 * | editor   | change                         | here (machine null) | paired computer |
 * | -------- | ------------------------------ | ------------------- | --------------- |
 * | operator | any                            | allow               | allow           |
 * | anyone   | the same, or narrower          | allow               | allow           |
 * | agent    | nothing to folder or anything  | confirm             | confirm         |
 * | agent    | folder to anything             | allow               | confirm         |
 */
export type HarnessScopeVerdict = { verdict: "allow" } | ({ verdict: "refuse" } & HarnessPermissionRefusal);

export function harnessScopeVerdict(
  editor: SettingsEditor,
  change: { machine: string | null; before: HarnessChangeScope; after: HarnessChangeScope },
): HarnessScopeVerdict {
  if (editor.kind !== "agent" || harnessScopeRank(change.after) <= harnessScopeRank(change.before)) {
    return { verdict: "allow" };
  }
  if (change.before === "nothing") {
    const again = change.after === "anything" ? "anything" : "its folder";
    return confirmed(editor, `let it change ${again} again, though it was made read-only`)
      ? { verdict: "allow" }
      : {
          verdict: "refuse",
          ...refuse(
            "harness_read_only_operator",
            "This agent was made read-only, and only the operator lets it change anything again, on the agent's page.",
          ),
        };
  }
  if (change.machine === null) {
    return { verdict: "allow" };
  }
  return confirmed(editor, `let it change anything on ${change.machine}, with its sandbox off on that computer`)
    ? { verdict: "allow" }
    : {
        verdict: "refuse",
        ...refuse(
          "harness_reach_operator",
          `Letting a harness agent change anything on ${change.machine} runs it with its sandbox off on that computer, so only the operator does it, on the agent's page.`,
        ),
      };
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
