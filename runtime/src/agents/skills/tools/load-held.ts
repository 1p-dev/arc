/**
 * The skills a `skills_load` leaves out because the model's window already
 * holds their full text, so a load would put the same text in twice (operator,
 * 2026-11-11: a skill already loaded is never sent again, by a pin or by a load).
 *
 * Two things hold a skill. The chat holds it when a tool result gave it in full
 * since the last compaction (a load, a hydrated search, a tool's guide): the
 * hydration record says so (`search/hydrate/record.ts`). The prompt holds it
 * when it is loaded for the session (a pin, a start's skills) and this run's
 * prompt carries it (`prompt-carried.ts`). A preview asks for something else, so
 * it skips nothing. A `persistent` load of a skill the chat holds keeps it, as a
 * pin does, and does not send it again: the prompt carries it after the next
 * compaction.
 */
import { loadSkill } from "../../../sessions/session-skill-state.js";

export type HeldSkillsInput = {
  /** The names still to load, after the skills the agent's own prompt holds were left out. */
  names: string[];
  /** Those left out already, for the one-line note. */
  baseLoaded: readonly string[];
  /** Those this kind of chat is not given (`skillsNotForChat`), for the note as well. */
  leftOut?: readonly string[];
  preview: boolean;
  persistent: boolean;
  agentId?: string;
  sessionKey: string;
  workspaceDir?: string;
  /** The skills a tool result gave this chat in full since its last compaction. */
  hydratedSkills?: (ctx: {
    agentId: string;
    sessionKey: string;
    workspaceDir?: string;
  }) => Promise<ReadonlySet<string>>;
  /** The skills loaded for the session that this run's prompt carries. */
  carriedAtStart?: () => Promise<ReadonlySet<string>>;
};

/** The names left to load, and the line telling the model what was left out and why. */
export async function skipHeldSkills(input: HeldSkillsInput): Promise<{ names: string[]; note: string }> {
  const { baseLoaded, leftOut = [], preview, persistent, agentId, sessionKey } = input;
  const known = Boolean(!preview && agentId && sessionKey);
  const inChat =
    known && input.hydratedSkills
      ? await input
          .hydratedSkills({ agentId: agentId ?? "", sessionKey, workspaceDir: input.workspaceDir })
          .catch(() => new Set<string>())
      : new Set<string>();
  const chatHolds = input.names.filter((name) => inChat.has(name));
  let names = input.names.filter((name) => !inChat.has(name));
  if (persistent && agentId && sessionKey) {
    for (const name of chatHolds) {
      await loadSkill(agentId, sessionKey, name);
    }
  }
  const carried =
    known && input.carriedAtStart ? await input.carriedAtStart().catch(() => new Set<string>()) : new Set<string>();
  const promptHolds = names.filter((name) => carried.has(name));
  names = names.filter((name) => !carried.has(name));
  const note = [
    baseLoaded.length > 0 ? `skipped, base prompt loaded: ${baseLoaded.join(", ")}` : "",
    leftOut.length > 0
      ? `not given: written for chats on Arc's own prompt, and this chat runs on a coding harness: ${leftOut.join(", ")}`
      : "",
    promptHolds.length > 0
      ? `skipped, pinned to this session and already in your prompt: ${promptHolds.join(", ")}`
      : "",
    chatHolds.length > 0
      ? `skipped, already in this chat in full (use that text${persistent ? "; kept for the rest of the session, and in your prompt again after a compaction" : ""}): ${chatHolds.join(", ")}`
      : "",
  ]
    .filter(Boolean)
    .join("\n");
  return { names, note };
}
