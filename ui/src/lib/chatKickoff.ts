// Chat kickoff: open a fresh chat and auto-send a starting prompt.
//
// Reusable primitive for "click this -> a new chat opens, already running this
// prompt". The notification bell (OperatorInbox) uses it for `open_chat`
// nudges, but anything in the UI can call `navigateToChatKickoff(navigate, ...)`
// to send the operator into a guided conversation.
//
// The prompt rides in React Router's `location.state` (not the URL) so it
// carries no length/encoding limits and isn't a shareable/leaky link. Index.tsx
// reads `ChatKickoffState.kickoff` on a fresh chat and turns it into an
// `autoSendMessage` that fires once on the empty session (onlyWhenEmpty).

import type { NavigateFunction } from "react-router-dom";

/** Shape stashed in `location.state` for a chat kickoff. */
export type ChatKickoffState = {
  kickoff?: {
    /** The text auto-sent as the operator's first message. */
    text: string;
  };
};

/**
 * Root-relative chat route for an agent. `main` (or omitted) maps to the bare
 * `/chat`; any other id becomes `/chat/<agentId>`. Matches the routing in
 * web-ui-pages and Index.tsx (single segment = a fresh chat with that agent).
 */
export function chatKickoffPath(agentId?: string): string {
  return agentId && agentId !== "main" ? `/chat/${agentId}` : "/chat";
}

/** Navigate to a fresh chat with `agentId` and auto-send `prompt` on arrival. */
export function navigateToChatKickoff(
  navigate: NavigateFunction,
  prompt: string,
  agentId?: string,
): void {
  const state: ChatKickoffState = { kickoff: { text: prompt } };
  navigate(chatKickoffPath(agentId), { state });
}
