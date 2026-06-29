// Chat kickoff: open a fresh chat and auto-send a starting prompt.
//
// Reusable primitive for "click this -> a new chat opens, already running this
// prompt". The notification bell (OperatorInbox) uses it for `open_chat`
// nudges, but anything in the UI can call `navigateToChatKickoff(navigate, ...)`
// to send the operator into a guided conversation.
//
// We navigate to a FRESH, unique session-key path (`agent:<id>:aa:nudge-...`),
// NOT the bare `/chat`. That matters: a bare `/chat` has no session key, so
// Index derives its runtime key from the (briefly churning) selected-agent id
// and remounts the chat as the agent list settles -- which cancels the one-shot
// auto-send timer before it fires. A session-key path pins the runtime key, so
// the chat mounts once and the kickoff lands (same trick flow-edit/onboarding
// use). The prompt itself rides in React Router `location.state` (no URL
// length/encoding limits, not a shareable/leaky link); Index reads it and turns
// it into an `autoSendMessage` that fires once on the empty session.

import type { NavigateFunction } from "react-router-dom";

/** Shape stashed in `location.state` for a chat kickoff. */
export type ChatKickoffState = {
  kickoff?: {
    /** The text auto-sent as the operator's first message. */
    text: string;
  };
};

/**
 * Mint a fresh, unique session key for a kickoff chat with `agentId` (omitted /
 * "main" -> the default agent). The `aa:` structural prefix + >=3 segments make
 * Index treat it as a session path (stable runtime key), and the random tail
 * keeps repeated clicks from colliding on one session.
 */
function freshKickoffSessionKey(agentId?: string): string {
  const agent = agentId && agentId.trim() ? agentId.trim() : "main";
  const stamp = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 8);
  return `agent:${agent}:aa:nudge-${stamp}-${rand}`;
}

/** Navigate to a fresh chat with `agentId` and auto-send `prompt` on arrival. */
export function navigateToChatKickoff(
  navigate: NavigateFunction,
  prompt: string,
  agentId?: string,
): void {
  const sessionKey = freshKickoffSessionKey(agentId);
  const path = `/chat/${sessionKey.split(":").join("/")}`;
  const state: ChatKickoffState = { kickoff: { text: prompt } };
  navigate(path, { state });
}
