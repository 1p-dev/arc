/**
 * What changing an agent's type means, in the operator's words: the one text
 * for the question on the agent's Tools page and for the permission card an
 * agent raises. The types themselves come from the gateway
 * (`agent.tools.catalogue`, `types`).
 */

export type ChangeableAgentType = "worker" | "coding";

export function isChangeableAgentType(value: unknown): value is ChangeableAgentType {
  return value === "worker" || value === "coding";
}

export type AgentTypeChangeCopy = {
  /** Ends "Make Helper ...". */
  noun: string;
  intro: string;
  /** What the agent loses or gets back, under its own heading. */
  difference: { heading: string; text: string };
  keeps: string;
  when: string;
};

// A stored skill list doesn't say who put a name there, so a skill the operator and Coding share leaves with Coding.
const KEEPS =
  "Its role, memory, files and chats, and tools or skills you added or denied yourself. One exception: going to Coding and back to Worker can drop a skill you added, if Coding has it too.";

/** What it keeps when the type's tools replace ones written by hand: none of those. */
export const KEEPS_WHEN_TOOLS_ARE_REPLACED =
  "Its role, memory, files and chats, and skills you added yourself. One exception: going to Coding and back to Worker can drop a skill you added, if Coding has it too.";

// A harness is handed the agent's instructions when its session opens, not at each message.
const WHEN =
  "This applies from its next message, in open chats too. A chat running on a coding harness takes all of it when its session next opens. You can change it back here at any time.";

export const AGENT_TYPE_CHANGE_COPY: Readonly<Record<ChangeableAgentType, AgentTypeChangeCopy>> = {
  coding: {
    noun: "a coding agent",
    intro: "It starts each chat with far less to read, and with the file and shell tools and the coding rules ready.",
    difference: {
      heading: "It loses",
      text: "Cards, panels, chat folders, avatars and starting teammates (it can still message them). It is no longer given your notes about yourself, or the standing guidance on saving memory, to-do lists and talking with people.",
    },
    keeps: KEEPS,
    when: WHEN,
  },
  worker: {
    noun: "a worker",
    intro: "It starts each chat with more to read, and loads file and shell tools when it needs them.",
    difference: {
      heading: "It gets back",
      text: "Cards, panels, chat folders, avatars and starting teammates, your notes about yourself, and the standing guidance on saving memory, to-do lists and talking with people.",
    },
    keeps: KEEPS,
    when: WHEN,
  },
};

type ToolLists = {
  alsoAllow: readonly string[];
  deny: readonly string[];
  /** The operator's own among `deny`: it settles whose a name is that the type denies too. */
  operatorDeny?: readonly string[];
};

const NO_LISTS: ToolLists = { alsoAllow: [], deny: [] };

/** Normalise a tool name as the gateway's policy matcher does (trim, lower-case, strip `oc_`). */
function normalizeToolName(name: string): string {
  const lower = name.trim().toLowerCase();
  return lower.startsWith("oc_") ? lower.slice(3) : lower;
}

/**
 * The lists the page shows for a newly picked type: the operator's own, which
 * are the current ones less what the old type put there, over the new type's.
 * As the gateway carries them (`agents/agent-profiles/type-lists.ts`).
 */
export function carryToolLists(
  current: ToolLists,
  from: ToolLists = NO_LISTS,
  to: ToolLists = NO_LISTS,
): { alsoAllow: string[]; deny: string[]; operatorDeny: string[] } {
  const fromAllow = new Set(from.alsoAllow.map(normalizeToolName));
  const fromDeny = new Set(from.deny.map(normalizeToolName));
  const keptDeny = new Set((current.operatorDeny ?? []).map(normalizeToolName));
  const allowed = current.alsoAllow.filter((name) => !fromAllow.has(normalizeToolName(name)));
  const denied = current.deny.filter((name) => {
    const tool = normalizeToolName(name);
    return !fromDeny.has(tool) || keptDeny.has(tool);
  });
  const allowedNames = new Set(allowed.map(normalizeToolName));
  const deniedNames = new Set(denied.map(normalizeToolName));
  return {
    alsoAllow: [
      ...new Set([...allowed, ...to.alsoAllow.filter((name) => !deniedNames.has(normalizeToolName(name)))]),
    ].sort(),
    deny: [
      ...new Set([...denied, ...to.deny.filter((name) => !allowedNames.has(normalizeToolName(name)))]),
    ].sort(),
    // All of them: the gateway keeps the ones the new type denies too, whatever their spelling.
    operatorDeny: [...new Set(denied)].sort(),
  };
}
