/**
 * Canon fact: when an AGENT may choose a model outside routing (Frank,
 * 2026-11-14: "if the user picks it it's ok - agents will require operator to
 * confirm unless they've been explicitly told to do it, any other part of the
 * automatic system cannot use non-routeable models by its own choice"; "It's a
 * simple switch actually - agents can request use of these models under certain
 * circumstances - on or off"; "they obviously cant flick that switch on, but
 * they can flick it off"; "they can also pick it if instructions have asked
 * them to").
 *
 * A model OUTSIDE ROUTING is one the one rule (model-routability.ts) does not
 * let run by itself: its account is kept out of the kind and it was not
 * allowed, or it is blocked. Three choosers meet it:
 *
 *   1. The operator: their own pick always runs (a pin, a chat's route they set
 *      or confirmed, a model their call names). A harness with `mcp.owner`
 *      speaks for them. This module is never asked for them.
 *   2. The automatic system (routing, Auto, fallbacks, a pick by need): never,
 *      whatever the switch says.
 *   3. An agent (any agent, and a harness without `mcp.owner`): decided here.
 *      With the instance's one switch, "Agents can ask to use models outside
 *      routing", OFF (the default): never; the operator can pick it in the
 *      model picker. ON: when an instruction the operator is RECORDED as
 *      writing (today, their own message in this turn) names the model or its
 *      provider (`instructionNamesModel`), it goes ahead with a warning that it
 *      bills per token; otherwise it asks on a card, and a yes is saved as the
 *      operator's confirmed choice.
 *
 * Only the operator turns the switch on. An agent may turn it off freely, like
 * any move down; turning it on is refused, and no card can do it.
 */

/** The switch's default: agents cannot choose a model outside routing until the operator says they may ask. */
export const AGENTS_MAY_ASK_OUTSIDE_ROUTING_DEFAULT = false;

/** What an agent's choice of a model comes to. */
export const AGENT_MODEL_CHOICE_OUTCOMES = ["free", "told", "ask", "refused"] as const;
export type AgentModelChoiceOutcome = (typeof AGENT_MODEL_CHOICE_OUTCOMES)[number];

/**
 * Pure. An agent's choice of a model: `free` when the rule lets it run by
 * itself; with the switch off, `refused`; with it on, `told` when an
 * instruction the operator wrote names it, else `ask`.
 */
export function decideAgentModelChoice(facts: {
  /** The one rule lets the model run by itself for the kind. */
  routable: boolean;
  /** The switch "Agents can ask to use models outside routing". */
  agentsMayAsk: boolean;
  /** An instruction the operator wrote names the model or its provider (`instructionNamesModel`). */
  told: boolean;
}): AgentModelChoiceOutcome {
  if (facts.routable) {
    return "free";
  }
  if (!facts.agentsMayAsk) {
    return "refused";
  }
  return facts.told ? "told" : "ask";
}

/**
 * The instruction an agent cites: where the operator's words are. Only a source
 * Player One keeps a RECORDED operator origin for can count, and today that is
 * one: the operator's own message that started this turn (the turn's recorded
 * owner authority, typed in the dashboard or sent by a harness with
 * `mcp.owner`). Nothing else has such a record, so nothing else counts,
 * whatever it says, and the choice asks on the card: a scheduled job (its
 * creator stamp is the same for a job the operator scheduled and one an
 * agent's cron tool made in the operator's chat, and an agent can rewrite its
 * message), a pinned file or text, an instruction file, a directive in a
 * workspace.
 */
export type InstructionRef =
  /** The operator's own message that started this turn. */
  | { kind: "message" }
  /** Anything else: never the operator's on its say-so. */
  | { kind: "other"; raw: string };

/** Pure. An instruction reference as a tool call carries it: `message` (also when left out); anything else is `other`. */
export function parseInstructionRef(raw: string | undefined): InstructionRef {
  const text = raw?.trim() ?? "";
  return !text || text === "message" ? { kind: "message" } : { kind: "other", raw: text };
}

/** The text's words as ids are written: split at spaces and sentence marks, `-`, `.`, `/` and `_` kept inside. */
function idWords(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[\s,;:!?()"'`<>[\]{}]+/u)
    .map((word) => word.replace(/[.]+$/u, ""))
    .filter(Boolean);
}

/** An id a bare word can name: one with a digit or a hyphen in it, so "auto" or "free" is no model's name in prose. */
function distinctiveId(id: string): boolean {
  return /[\d-]/u.test(id);
}

/**
 * Pure. Whether an instruction's text names the model or its provider: the
 * provider's id as a whole word, the full `provider/model` reference, the
 * model's id as a whole word when it is distinctive (it carries a digit or a
 * hyphen, so "auto" or "free" in a sentence names nothing), or the model's
 * name as whole words in a row, any case ("GPT-6 Sol" names a row called that,
 * and "gpt-6-sol-mini" does not; a one-word name without a digit counts for
 * nothing). A name, never a meaning: no sentence is read.
 */
export function instructionNamesModel(params: {
  text: string | undefined;
  provider: string;
  model?: string;
  /** Other names the row goes by: the model's name, the provider's name. */
  names?: readonly string[];
}): boolean {
  const text = params.text?.trim();
  if (!text) {
    return false;
  }
  const textWords = idWords(text);
  const provider = params.provider.trim().toLowerCase();
  const model = params.model?.trim().toLowerCase();
  const bare = model ? model.slice(model.lastIndexOf("/") + 1) : undefined;
  const slash = model?.indexOf("/") ?? -1;
  const qualified = model !== undefined && slash > 0 && model.slice(0, slash) === provider;
  const fullRef = model ? (qualified ? model : `${provider}/${model}`) : undefined;
  const modelIds = new Set([model, bare].filter((id): id is string => typeof id === "string" && distinctiveId(id)));
  for (const word of textWords) {
    if (word === provider || (fullRef && word === fullRef) || modelIds.has(word)) {
      return true;
    }
  }
  for (const name of params.names ?? []) {
    const needle = idWords(name);
    if (needle.length === 0 || (needle.length === 1 && !distinctiveId(needle[0] ?? ""))) {
      continue;
    }
    for (let start = 0; start + needle.length <= textWords.length; start += 1) {
      if (needle.every((part, offset) => textWords[start + offset] === part)) {
        return true;
      }
    }
  }
  return false;
}
