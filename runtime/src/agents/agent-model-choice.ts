/**
 * The one gate an agent's choice of a model outside routing goes through: a
 * pin, a chat's route, an agent's chain, allowing a model, placing an account
 * up for a kind, and a harness's `/model` without `mcp.owner`
 * (canon/agent-model-choice.ts has the rule).
 *
 * It gathers the facts the canon decides on: the switch "Agents can ask to use
 * models outside routing" (the routing store), and whether words the operator
 * is RECORDED as writing name the model or its provider. The agent may cite a
 * source (`instruction`); its words are never taken on trust, and Player One
 * reads them itself:
 *
 *   - `message`: the words that started this run, held by the run only on a
 *     positive record (`run-operator-text.ts`): the operator's own message
 *     (typed in the dashboard, or sent by a harness with `mcp.owner`), or the
 *     words of a scheduled job the operator's own connection wrote, for that
 *     job's run (`cron/written-by.ts`).
 *   - `pins`: inside an arc the operator approved (`sessions/arc-approval.ts`),
 *     the files and notes pinned to this session by the operator or a session
 *     above it: its brief and directives. Not the ones it pinned itself.
 *   - left out: both.
 *
 * Nothing else counts, and the choice asks on the card: a job's `payload.origin`
 * (whose turn its run acts as, which an agent's cron tool in the operator's
 * chat stamps `operator` too), a pin outside an approved arc, the instruction
 * files, and any file in a workspace an agent could have written.
 */

import {
  type AgentModelChoiceOutcome,
  decideAgentModelChoice,
  type InstructionRef,
  instructionNamesModel,
  parseInstructionRef,
} from "../canon/agent-model-choice.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionPin } from "../config/sessions/types.js";
import { loadSessionEntry } from "../gateway/session-utils.lookup.js";
import { approvedArcOf } from "../sessions/arc-approval.js";
import { isSessionAncestor } from "../sessions/session-subtree.js";
import { preparePinnedFiles } from "./pi-embedded-runner/pinned-files-context.js";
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
  /** For `ask`: why each source read did not count. */
  notTold?: string;
};

/** An instruction's words and where they are, when the operator wrote them; or why it does not count. */
type InstructionText = { text: string; where: string } | { notOperators: string };

/** Where the brief and directives of a session in an approved arc are, in the words an answer names them by. */
const ARC_PINS_WHERE = "the brief and directives pinned to you in an arc the operator approved";

function readRunWords(caller: AgentModelChoiceCaller): InstructionText {
  return (
    readRunOperatorText(caller.runId) ?? {
      notOperators:
        "this turn did not start with the operator's own words (their message, or a scheduled job they wrote)",
    }
  );
}

/** Handed down: pinned by the operator, or by a session the stored links prove above this one. */
function handedDown(pin: SessionPin, sessionKey: string): boolean {
  if ("operator" in pin.by) {
    return true;
  }
  return pin.by.sessionKey !== sessionKey && isSessionAncestor({ ancestorKey: pin.by.sessionKey, sessionKey });
}

/** The files and notes pinned to a session inside an approved arc, by its manager or the operator, as delivery reads them. */
async function readArcPins(caller: AgentModelChoiceCaller): Promise<InstructionText> {
  const sessionKey = caller.sessionKey?.trim();
  const arc = sessionKey ? approvedArcOf(sessionKey) : null;
  if (!sessionKey || !arc) {
    return { notOperators: "this session is not working inside an arc the operator approved" };
  }
  try {
    const { cfg, entry, canonicalKey } = loadSessionEntry(sessionKey);
    const pins = (entry?.pins ?? []).filter(
      (pin) => (pin.kind === "file" || pin.kind === "text") && handedDown(pin, canonicalKey),
    );
    const prepared = await preparePinnedFiles({
      cfg: caller.cfg ?? cfg,
      sessionKey: canonicalKey,
      entry: { pins, spawnedWorkspaceDir: entry?.spawnedWorkspaceDir },
    });
    const text = (prepared?.blocks ?? [])
      .filter((block) => block.hasText)
      .map((block) => block.full)
      .join("\n\n");
    return text ? { text, where: ARC_PINS_WHERE } : { notOperators: "no brief or directive is pinned to you" };
  } catch {
    return { notOperators: "the brief and directives pinned to you could not be read" };
  }
}

type InstructionSource = (caller: AgentModelChoiceCaller) => InstructionText | Promise<InstructionText>;

/** The sources a cited instruction points at, in the order they are read. */
function sourcesFor(ref: InstructionRef): InstructionSource[] {
  switch (ref.kind) {
    case "message":
      return [readRunWords];
    case "pins":
      return [readArcPins];
    case "recorded":
      return [readRunWords, readArcPins];
    case "other":
      return [
        () => ({
          notOperators:
            `Arc keeps no record that the operator wrote "${ref.raw}"; what counts is their own message in ` +
            "this turn, a scheduled job they wrote, or, in an arc they approved, the brief and directives pinned to you",
        }),
      ];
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
  /** The source the agent cites: `message`, `pins`, or left out for both; anything else asks on the card. */
  instruction?: string;
  /**
   * Non-chat one-off calls (no chat model picker): check the operator's recorded words even while
   * "Agents can ask to use models outside routing" is off, and honour an explicit pick (`told`).
   */
  honourExplicitPickWhenSwitchOff?: boolean;
}): Promise<AgentModelChoiceResult> {
  const agentsMayAsk = readAgentsMayAskOutsideRouting();
  const honourWhenOff = params.honourExplicitPickWhenSwitchOff === true;
  if (params.routable || (!agentsMayAsk && !honourWhenOff)) {
    return {
      outcome: decideAgentModelChoice({ routable: params.routable, agentsMayAsk, told: false }),
      agentsMayAsk,
    };
  }
  const notTold: string[] = [];
  for (const source of sourcesFor(parseInstructionRef(params.instruction))) {
    const read = await source(params.caller);
    if ("notOperators" in read) {
      notTold.push(read.notOperators);
      continue;
    }
    if (
      instructionNamesModel({ text: read.text, provider: params.provider, model: params.model, names: params.names })
    ) {
      return {
        outcome: decideAgentModelChoice({
          routable: false,
          agentsMayAsk,
          told: true,
          ...(honourWhenOff ? { honourExplicitPickWhenSwitchOff: true } : {}),
        }),
        agentsMayAsk,
        toldBy: read.where,
      };
    }
    notTold.push(`${read.where} does not name it`);
  }
  return {
    outcome: decideAgentModelChoice({
      routable: false,
      agentsMayAsk,
      told: false,
      ...(honourWhenOff ? { honourExplicitPickWhenSwitchOff: true } : {}),
    }),
    agentsMayAsk,
    notTold: notTold.join("; "),
  };
}
