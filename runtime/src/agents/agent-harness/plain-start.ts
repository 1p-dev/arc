/**
 * Where a new chat with an agent on a computer's own sign-in starts when nobody picks a harness for it, asked before
 * one is started (`routing.eligibleHarnesses` with the agent named). A routing rule or the agent's routing profile can
 * send it to another harness, and then its own sign-in decides nothing. The answer is the start's own decision
 * (`resolveSessionStartTarget`), which starts and writes nothing.
 */

import type { ChainEntryHarness } from "../../canon/chain-entry.js";
import { harnessRunsOnOwnSignIn } from "../../canon/harnesses/index.js";
import { withoutNothingWasStarted } from "../../canon/nothing-started.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import {
  type EligibleHarnessesResult,
  resolveSessionStartTarget,
  type SessionStartTargetDecision,
} from "./session-target-decision.js";
import { getAgentHarness } from "./store.js";

const log = createSubsystemLogger("agent-harness");

/**
 * The harness such a chat starts on, the start's own sentence when the rule or profile leaves it nowhere to go, or that
 * it couldn't be worked out.
 */
export type PlainStart = { harness: ChainEntryHarness } | { refused: string } | { unread: true };

/**
 * `answer` with `start` when a plain start doesn't go to the agent's own harness. The rows stay as they are: they answer
 * for a harness that is picked.
 */
export async function withPlainStart(
  answer: EligibleHarnessesResult,
  params: {
    cfg: PlayerOneConfig;
    agentId: string;
    projectId?: string;
    poolId?: string;
    /** The caller may see the names of the computers and homes in a refusal. */
    forOperator: boolean;
  },
): Promise<EligibleHarnessesResult & { start?: PlainStart }> {
  const { cfg, agentId, projectId, poolId } = params;
  const row = getAgentHarness(agentId);
  // With a model named, the question is about that model and not about a plain start.
  if (answer.entry || !row || !harnessRunsOnOwnSignIn(row.harness)) {
    return answer;
  }
  let decision: SessionStartTargetDecision;
  try {
    decision = await resolveSessionStartTarget({
      agentId,
      cfg,
      judgeModel: {},
      ...(params.forOperator ? {} : { redactSignInLocations: true }),
      poolScope: {
        agentId,
        // A new chat in the Default Project is filed in none, so a rule for that project doesn't match its start. Its
        // pool is still that project's (`resolveEffectiveHarnessPool`).
        ...(projectId && projectId !== DEFAULT_PROJECT_ID ? { projectId } : {}),
        ...(poolId ? { sessionPoolId: poolId, sessionPoolAssignedBy: "operator" as const } : {}),
      },
    });
  } catch (error) {
    // The rows are still good for a harness that is picked.
    log.warn(`evt=plain-start-unread agent=${agentId} error=${error instanceof Error ? error.name : "Error"}`);
    return { ...answer, start: { unread: true } };
  }
  if (decision.kind === "native") {
    return { ...answer, start: { harness: "arc" } };
  }
  if (decision.kind === "target" && decision.target.harness !== row.harness) {
    return { ...answer, start: { harness: decision.target.harness } };
  }
  // A refusal of the agent's own harness is already on its row. Told apart by the code, since the sentences can differ
  // in the names they leave out.
  const ownCode = answer.harnesses.find((option) => option.harness === row.harness)?.code;
  return decision.kind === "refused" && decision.code !== ownCode
    ? { ...answer, start: { refused: withoutNothingWasStarted(decision.error) } }
    : answer;
}
