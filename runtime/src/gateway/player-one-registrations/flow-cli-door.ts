/**
 * What a flow's `rt.ask_agent` means for a model that runs as a program on this computer (`agents/cli-owner-turn.ts`),
 * in one place. Read by nothing else: what the flow's turn may otherwise do, tools included, is decided as before.
 *
 * A question asked for a run of a flow the owner or one of his agents built (`isRestrictedAskAgentFlowRun`), whatever
 * started the run, may start such a program as his own turn, as `flow.runtime.callAgent` already may for such a run.
 * Any other run's question is judged by its origin, as any other flow message is.
 */
import type { CliOwnerRunDoor } from "../../agents/cli-owner-runs.js";
import type { FlowRun } from "../../flowdown/lib/types.js";
import { isRestrictedAskAgentFlowRun } from "../../flowdown/runtime/grants.js";

/** The mark a flow's agent call puts on its agent run (`agents/cli-owner-runs.ts`), if any. */
export function flowCallCliDoor(
  run: FlowRun,
  call: { ownerFlowAsk: boolean },
  isRestricted: (run: FlowRun) => boolean = isRestrictedAskAgentFlowRun,
): CliOwnerRunDoor | undefined {
  try {
    return call.ownerFlowAsk && !isRestricted(run) ? { kind: "flow-ask" } : undefined;
  } catch {
    return undefined;
  }
}
