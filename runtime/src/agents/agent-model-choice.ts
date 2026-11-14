/**
 * The one gate an agent's choice of a model outside routing goes through: a
 * pin, a chat's route, an agent's chain, allowing a model, placing an account
 * up for a kind, and a harness's `/model` without `mcp.owner`
 * (canon/agent-model-choice.ts has the rule).
 *
 * It gathers the facts the canon decides on: the switch "Agents can ask to use
 * models outside routing" (the routing store), and whether an instruction the
 * operator is RECORDED as writing names the model or its provider. The agent
 * cites the instruction (`instruction`); it is never taken on trust, and a
 * source counts only when Player One holds a recorded operator origin for it:
 *
 *   - `message` (or none): the operator's own message that started this run
 *     (`run-operator-text.ts`): the turn's recorded owner authority (the
 *     operator, or a harness with `mcp.owner`), on a message that entered from
 *     outside this instance's sessions: never another agent's words, a system
 *     entry, a channel guest's or a harness's without `mcp.owner`;
 *   - `job:<id>`: a scheduled job stamped `origin: "operator"` AND created
 *     from the operator's own scheduler, which the gateway records as the
 *     creating chat client (`createdBy`, gateway/server-methods/cron.ts). The
 *     origin alone does not tell it from a job an agent's cron tool made in the
 *     operator's chat, which carries the same origin and the turn's sender.
 *
 * Nothing else counts today: a pinned file or text (`pins.add` records the
 * operator as pinner for any caller with the scope, and a pinned file can be
 * rewritten afterwards), the instruction files (written by `instructions.set`
 * with no origin stamp), and any file in a workspace an agent could have
 * written. Those fall back to the card */

import {
  type AgentModelChoiceOutcome,
  decideAgentModelChoice,
  type InstructionRef,
  instructionNamesModel,
  parseInstructionRef,
} from "../canon/agent-model-choice.js";
import type { PlayerOneConfig } from "../config/config.js";
import { loadCronStore, resolveCronStorePath } from "../cron/store.js";
import type { CronJob } from "../cron/types.js";
import { INTERNAL_MESSAGE_CHANNEL, isChatUiClient } from "../utils/message-channel.js";
import { readRunOperatorText } from "./run-operator-text.js";
import { readAgentsMayAskOutsideRouting } from "./routing/store.js";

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

/**
 * Pure. A job Player One records as the operator's own: stamped `origin:
 * "operator"` and created from the operator's own scheduler, which the gateway
 * stamps with the creating chat client's id. A job an agent's cron tool made
 * carries the turn's sender instead (in a dashboard chat, the sender
 * `operator`), and an unstamped one names no creator: neither counts.
 */
export function cronJobMadeByOperator(job: Pick<CronJob, "createdBy" | "payload">): boolean {
  const createdBy = job.createdBy;
  return (
    job.payload.origin === "operator" &&
    createdBy !== undefined &&
    createdBy.provider === INTERNAL_MESSAGE_CHANNEL &&
    isChatUiClient({ id: createdBy.senderId })
  );
}

function cronPayloadText(job: CronJob): string {
  const payload = job.payload;
  switch (payload.kind) {
    case "agentTurn":
      return payload.message;
    case "systemEvent":
      return payload.text;
    default:
      return payload.systemMessage;
  }
}

async function cronJobText(id: string, cfg: PlayerOneConfig | undefined): Promise<InstructionText> {
  const store = await loadCronStore(resolveCronStorePath(cfg?.cron?.store));
  const job = store.jobs.find((candidate) => candidate.id === id);
  if (!job) {
    return { notOperators: `there is no scheduled job "${id}"` };
  }
  if (!cronJobMadeByOperator(job)) {
    return { notOperators: `scheduled job "${id}" was not made by the operator` };
  }
  return { text: cronPayloadText(job), where: `the operator's scheduled job "${job.name || id}"` };
}

async function readInstruction(ref: InstructionRef, caller: AgentModelChoiceCaller): Promise<InstructionText> {
  try {
    switch (ref.kind) {
      case "message": {
        const text = readRunOperatorText(caller.runId);
        return text
          ? { text, where: "the operator's message in this turn" }
          : { notOperators: "this turn did not start with the operator's own message" };
      }
      case "job":
        return await cronJobText(ref.id, caller.cfg);
      case "other":
        return {
          notOperators: `Player One keeps no record that the operator wrote "${ref.raw}"; only their message in this turn or a job they scheduled counts`,
        };
    }
  } catch {
    return { notOperators: "the instruction could not be read" };
  }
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
  /** The instruction the agent cites: `message` (the default) or `job:<id>`. */
  instruction?: string;
}): Promise<AgentModelChoiceResult> {
  const agentsMayAsk = readAgentsMayAskOutsideRouting();
  if (params.routable || !agentsMayAsk) {
    return {
      outcome: decideAgentModelChoice({ routable: params.routable, agentsMayAsk, told: false }),
      agentsMayAsk,
    };
  }
  const read = await readInstruction(parseInstructionRef(params.instruction), params.caller);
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
