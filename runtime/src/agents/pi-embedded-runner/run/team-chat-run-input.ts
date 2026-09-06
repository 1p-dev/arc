import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { applyTeamChatToPersistedMessage, type TeamChatRunContext } from "../../../sessions/team-chat.js";

/**
 * Give the run's own input the team-chat record it already earns on disk.
 *
 * Attribution at the provider boundary reads each message's own `teamChat`
 * record (finding F8): identical live and replayed, and byte-stable in the
 * cached prefix. The current turn was the one message that could not be read
 * that way, because `applyTeamChatToPersistedMessage` stamps the copy handed to
 * persistence and never the copy pi keeps in `agent.state.messages`. The
 * annotator therefore carried a fallback -- "the newest user message with no
 * record of its own is the current turn" -- and the runtime's own hidden
 * records are newer than the turn: `openclaw.reply_time_context` is appended at
 * pi's steering seam immediately before the provider call, and `convertToLlm`
 * rebuilds every `role: "custom"` record as a bare `{ role: "user", content,
 * timestamp }`, so it arrives indistinguishable from speech. Five agents read
 * the marker over a bare timestamp as a teammate message delivered with an
 * empty body (shakedown 0.3.193, N5).
 *
 * The gap closes at the source rather than at the boundary: pi's own copy is
 * stamped with the run's record before pi ever sees it, so every incoming
 * teammate turn -- current or replayed -- is attributed from a record it
 * carries, and there is nothing left to guess.
 *
 * `applyTeamChatToPersistedMessage` is deliberately the same function
 * persistence uses, called with the same `TeamChatRunContext`, so the record
 * written to the transcript is the same record with the same `runId`, and the
 * persistence-side call becomes the no-op its own guard already provides for a
 * message that arrives carrying one. The marker itself is never written here:
 * it stays provider-copy-only (`engram/events/2026/08/01.md`).
 */

type PromptCapableAgent = {
  prompt: (input: unknown, images?: unknown) => Promise<void>;
  /**
   * pi's own `Agent.normalizePromptInput`. Preferred over rebuilding the shape
   * here, so a string prompt is stamped on exactly the message pi would have
   * built rather than on a copy of it that can drift.
   */
  normalizePromptInput?: (input: unknown, images?: unknown) => AgentMessage[];
};

export function installIncomingTeamChatRunInputRecord(params: {
  agent: unknown;
  teamChat: TeamChatRunContext | undefined;
}): (() => void) | undefined {
  const teamChat = params.teamChat;
  if (teamChat?.record.direction !== "incoming") {
    return undefined;
  }
  const agent = params.agent as PromptCapableAgent;
  const originalPrompt = agent.prompt;
  if (typeof originalPrompt !== "function") {
    return undefined;
  }
  const stamp = (message: AgentMessage): AgentMessage => applyTeamChatToPersistedMessage(message, teamChat);
  // `Agent.prompt` takes an array, one message, or a bare string, and
  // `AgentSession` always hands it an array (`_runAgentPrompt`). The string arm
  // matters all the same: a caller on that arm would otherwise be attributed by
  // nothing at all, silently, and two of this repository's own suites drive pi
  // that way. Normalising through pi's own method keeps the stamped message the
  // exact message pi would have built.
  const normalize = (input: unknown, images: unknown): AgentMessage[] | undefined => {
    if (Array.isArray(input)) {
      return input as AgentMessage[];
    }
    if (input && typeof input === "object") {
      return [input as AgentMessage];
    }
    if (typeof input !== "string") {
      return undefined;
    }
    if (typeof agent.normalizePromptInput === "function") {
      return agent.normalizePromptInput(input, images);
    }
    // A floor for the day pi renames its normaliser: the same shape, built here.
    const content: unknown[] = [{ type: "text", text: input }];
    if (Array.isArray(images) && images.length > 0) {
      content.push(...images);
    }
    return [{ role: "user", content, timestamp: Date.now() } as unknown as AgentMessage];
  };
  const patchedPrompt = (input: unknown, images?: unknown): Promise<void> => {
    const messages = normalize(input, images);
    if (!messages) {
      return originalPrompt.call(agent, input, images);
    }
    return originalPrompt.call(
      agent,
      messages.map((message) => stamp(message)),
      images,
    );
  };
  agent.prompt = patchedPrompt;
  return () => {
    if (agent.prompt === patchedPrompt) {
      agent.prompt = originalPrompt;
    }
  };
}
