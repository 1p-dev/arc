/**
 * The one gate an agent's choice of a model outside routing goes through: a
 * pin, a chat's route, an agent's chain, allowing a model, placing an account
 * up for a kind, and a harness's `/model` without `mcp.owner`
 * (canon/agent-model-choice.ts has the rule).
 *
 * It gathers the facts the canon decides on: the switch "Agents can ask to use
 * models outside routing" (the routing store), and whether an instruction the
 * operator is RECORDED as writing names the model or its provider. The agent
 * cites the instruction (`instruction`); it is never taken on trust, and today
 * one source has such a record: `message` (or none), the operator's own
 * message that started this run (`run-operator-text.ts` holds it only on a
 * positive record: an owner's turn started by a message typed in the
 * dashboard, or sent by a harness with `mcp.owner`).
 *
 * Nothing else counts, and the choice asks on the card: a scheduled job (the
 * gateway stamps the same creator on a job the operator scheduled and on one
 * an agent's cron tool made in their chat, and an agent can rewrite its
 * message), a pinned file or text (`pins.add` records the operator as pinner
 * for any caller with the scope, and a pinned file can be rewritten), the
 * instruction files (written by `instructions.set` with no origin stamp), and
 * any file in a workspace an agent could have written */

import {
  type AgentModelChoiceOutcome,
  decideAgentModelChoice,
  type InstructionRef,
  instructionNamesModel,
  parseInstructionRef,
} from "../canon/agent-model-choice.js";
import type { PlayerOneConfig } from "../config/config.js";
import { readAgentsMayAskOutsideRouting } from "./routing/store.js";
import { readRunOperatorText } from "./run-operator-text.js";

/** Who is choosing, as the tool's run knows it. */
export type AgentModelChoiceCaller = { runId?: string; sessionKey?: string; cfg?: PlayerOneConfig };

/** The gate's answer: the canon's outcome, the switch's state, and the instruction it relied on or set aside. */
export type AgentModelChoiceResult = {
  outcome: AgentModelChoiceOutcome;
  /** The switch "Agents can ask to use models outside routing". */
  agentsMayAsk: boolean;
  /** For `told`: the operator's instruction that names it, in words ("the operator's message in this turn"). */
  toldBy?: string;
  /** For `ask` with an instruction cited: why it did not count. */
  notTold?: string;
};

/** An instruction's words and where they are, when the operator wrote them; or why it does not count. */
type InstructionText = { text: string; where: string } | { notOperators: string };

function readInstruction(ref: InstructionRef, caller: AgentModelChoiceCaller): InstructionText {
  if (ref.kind === "other") {
    return {
      notOperators: `Player One keeps no record that the operator wrote "${ref.raw}"; only their own message in this turn counts`,
    };
  }
  const text = readRunOperatorText(caller.runId);
  return text
    ? { text, where: "the operator's message in this turn" }
    : { notOperators: "this turn did not start with the operator's own message" };
}

/**
 * An agent's choice of a model, or of an account for a kind (`model` left
 * out): `free` when the rule lets it run by itself; with the switch off,
 * `refused`; with it on, `told` when the cited instruction is the operator's
 * and names it, else `ask`.
 */
export async function resolveAgentModelChoice(params: {
  provider: string;
  model?: string;
  /** Other names it goes by: the model's name, the provider's name. */
  names?: readonly string[];
  /** The one rule lets it run by itself (chat-row-routability.ts, or the account's place for the kind). */
  routable: boolean;
  caller: AgentModelChoiceCaller;
  /** The instruction the agent cites: `message` (the default); anything else asks on the card. */
  instruction?: string;
}): Promise<AgentModelChoiceResult> {
  const agentsMayAsk = readAgentsMayAskOutsideRouting();
  if (params.routable || !agentsMayAsk) {
    return {
      outcome: decideAgentModelChoice({ routable: params.routable, agentsMayAsk, told: false }),
      agentsMayAsk,
    };
  }
  const read = readInstruction(parseInstructionRef(params.instruction), params.caller);
  const told =
    "text" in read &&
    instructionNamesModel({ text: read.text, provider: params.provider, model: params.model, names: params.names });
  const outcome = decideAgentModelChoice({ routable: false, agentsMayAsk, told });
  if (outcome === "told" && "where" in read) {
    return { outcome, agentsMayAsk, toldBy: read.where };
  }
  return {
    outcome,
    agentsMayAsk,
    notTold:
      "notOperators" in read
        ? read.notOperators
        : params.instruction
          ? `${read.where} does not name it`
          : `${read.where} does not name it, and no other instruction was cited`,
  };
}
