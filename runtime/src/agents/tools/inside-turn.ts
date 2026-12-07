import { turnOriginIsOperator } from "../pins/turn-origin-is-operator.js";
import type { SessionOwnerAuthoritySource } from "../session-owner-authority.js";
import { resolveSubagentReach } from "../subagent-reach.js";
import { readRunTurnOrigin } from "../turn-origin.js";

/**
 * Whether this turn may change what a session keeps or what it costs: its
 * pins (`pins-tool.ts`) and its compaction settings (`compaction-tool.ts`).
 *
 * - `reach`: a sandboxed session, a turn a remote peer started, a chat another
 *   instance opened, and a tool built without its run's facts (the HTTP
 *   `/tools/invoke` route), which cannot show it is none of those
 *   (`agents/subagent-reach.ts`).
 * - `outside`: a turn whose origin is not the operator's
 *   (`pins/turn-origin-is-operator.ts`): one a channel contact, a hook, a scheduled
 *   job, an app on the API or another instance started, through however many
 *   sessions, and one that carries no origin.
 *
 * Undefined when the turn may: the operator's, and work the operator's turns
 * passed on.
 */
export type InsideTurnRefusal = "reach" | "outside";

/**
 * Who counts as outside, as a refusal for `outside` says it: the start of the
 * sentence, which each tool ends with what it cannot do.
 */
export const OUTSIDE_TURN_WHO =
  "This turn came from outside this installation (a channel contact, another instance, a hook or an app on the API, a scheduled job one of them set or whose creator is unknown, or work one of them passed on)";

/**
 * Who may, as a refusal for `outside` ends: a timer, a scheduled job and a
 * teammate's message act as whoever set or sent them, and a job made in the
 * dashboard's scheduler is the operator's.
 */
export const INSIDE_TURN_WHO =
  "The operator's own turns can, and a timer, a scheduled job or a teammate's message that one of them set or sent acts as that turn, as does a job made in the scheduler.";

export type InsideTurnCaller = {
  sessionKey: string;
  sandboxed?: boolean;
  runId?: string;
  senderIsOwner?: boolean;
  ownerAuthoritySource?: SessionOwnerAuthoritySource;
};

export function readInsideTurnRefusal(caller: InsideTurnCaller): InsideTurnRefusal | undefined {
  const { sessionKey, sandboxed, runId, senderIsOwner } = caller;
  if (resolveSubagentReach({ sessionKey, sandboxed, runId, senderIsOwner }) !== "descendants") {
    return "reach";
  }
  if (!turnOriginIsOperator(runId)) {
    return "outside";
  }
  return undefined;
}

/**
 * The tools a turn from outside may not run: the operator's setup tools, `providers` (accounts, keys, billing),
 * `site_admin` (the config, agents, restart) and `voice_setup` (voices and the voice account) and `operator_channel_config`
 * (the operator's verified channel rows: exec approvers, where alerts go), and `cli_mirror` and `hosting`, which run commands on the host. None of them is
 * owner-only, since main's own work (a teammate's message, a timer, a job the operator made) runs them without the
 * owner's authority; what they must not take is a contact's, a group's, a hook's or an app's turn, which reached them
 * on main through a channel DM (T-1207). So the verdict is the turn's origin (`turnOriginIsOperator`), as for pins,
 * plus the run's mark for the operator's own message in a group or a contact's chat (`withSessionPassOnMark`), whose
 * turn holds the others' words. A call with no run (the HTTP `/tools/invoke` route) cannot show it is inside, and is
 * refused too.
 *
 * The tools stay offered; a call is refused before it does anything, with the words `operatorSetupRefusal` gives.
 * Each is wrapped where it is registered (`core-tools-install.ts`).
 */

/** Whether this run's turn may run these tools: its origin is the operator's, in a chat of theirs. */
export function operatorSetupTurnAllowed(runId: string | undefined): boolean {
  return turnOriginIsOperator(runId) && readRunTurnOrigin(runId).sessionRefused !== true;
}

/** The refusal an outside turn meets on `tool`. */
export function operatorSetupRefusal(tool: string): string {
  return `${OUTSIDE_TURN_WHO}, so it cannot use ${tool}: only the operator's own chats, and work they start, can. Nothing was done. ${INSIDE_TURN_WHO}`;
}

/** `tool` refusing every call from a turn that is not the operator's (`operatorSetupTurnAllowed`). */
export function refuseOutsideTurns<T extends { name: string; execute: (...args: never[]) => Promise<unknown> }>(
  tool: T,
  runId: unknown,
): T {
  const execute = tool.execute;
  const id = typeof runId === "string" ? runId : undefined;
  const guarded = async (...args: Parameters<T["execute"]>) => {
    if (!operatorSetupTurnAllowed(id)) {
      const message = operatorSetupRefusal(tool.name);
      const details = { status: "error", error: "outside_turn", message };
      return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details };
    }
    return await execute(...args);
  };
  return { ...tool, execute: guarded as T["execute"] };
}
