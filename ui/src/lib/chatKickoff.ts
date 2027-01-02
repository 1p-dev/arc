// Chat kickoff: open a fresh chat and auto-send a starting prompt.
//
// Reusable primitive for "click this -> a new chat opens, already running this
// prompt". The notification bell (OperatorInbox) uses it for `open_chat`
// nudges, but anything in the UI can call `navigateToChatKickoff(navigate, ...)`
// to send the operator into a guided conversation.
//
// We navigate to a fresh, unique session-key path (`agent:<id>:aa:<uuid>`),
// NOT the bare `/chat`. That matters: a bare `/chat` has no session key, so
// Index derives its runtime key from the (briefly churning) selected-agent id
// and remounts the chat as the agent list settles -- which cancels the one-shot
// auto-send timer before it fires. A session-key path pins the runtime key, so
// the chat mounts once and the kickoff lands (same trick flow-edit/onboarding
// use). The prompt itself rides in React Router `location.state` (no URL
// length/encoding limits, not a shareable/leaky link); Index reads it and turns
// it into an `autoSendMessage` that fires once on the empty session.

import { newChatSessionKey } from "@/lib/harness-agents";
import type { NavigateFunction } from "react-router-dom";

import { hiddenKickoffAutoSend } from "./hiddenKickoff";

/** Shape stashed in `location.state` for a chat kickoff. */
export type ChatKickoffState = {
  kickoff?: {
    /** The text auto-sent as the operator's first message. */
    text: string;
    /** Hide the synthetic first message and show only the agent's reply. */
    hidden?: boolean;
    /** Skills the new chat starts with, pinned by the runtime before the first turn. */
    skills?: string[];
    /** Starter chat id from Things to try; marked used once the first send is accepted. */
    starterId?: string;
    /** Icon reference (`lucide:<name>`) applied to the new chat once accepted. */
    picture?: string;
  };
};

export interface ChatKickoffOptions {
  /** Use an already prepared session, for example one assigned to a Project. */
  sessionKey?: string;
  /** Send a synthetic kickoff which is never shown as an operator message. */
  hidden?: boolean;
  /**
   * Skills the new chat starts with. They ride the first send as
   * `sessionOverrides.skills`, and the runtime pins them into the session
   * before the turn runs, so the agent has them from its first reply and the
   * transcript shows nothing of it.
   */
  skills?: string[];
  /** Starter chat id from Things to try; marked used once the first send is accepted. */
  starterId?: string;
  /** Icon reference (`lucide:<name>`) applied to the new chat once accepted. */
  picture?: string;
}

/**
 * Mint a fresh, unique session key for a kickoff chat with `agentId` (omitted /
 * "main" -> the default agent). The `aa:` structural prefix and UUID make
 * Index treat it as a session path (stable runtime key), while the UUID keeps
 * repeated clicks from colliding on one session.
 */
export function createChatKickoffSessionKey(agentId?: string): string {
  const agent = agentId && agentId.trim() ? agentId.trim() : "main";
  return newChatSessionKey(agent);
}

/**
 * The router state to leave behind once a kickoff has been read, or null when
 * nothing else was riding along.
 *
 * `location.state` is `history.state`: it survives a reload, and a kickoff
 * lands directly on its final session path, so nothing ever navigates away to
 * shed it. Left in place it re-fires the prompt on every reload. Returns
 * `undefined` when there is no kickoff to consume, so callers can skip the
 * history rewrite entirely.
 */
export function consumeChatKickoffState(
  state: ChatKickoffState | null | undefined,
): Record<string, unknown> | null | undefined {
  if (!state?.kickoff) return undefined;
  const { kickoff: _consumed, ...rest } = state as Record<string, unknown> & ChatKickoffState;
  return Object.keys(rest).length > 0 ? rest : null;
}

/** Resolve router state into the one-shot configuration consumed by chat. */
export function resolveChatKickoffAutoSend(
  state: ChatKickoffState | null | undefined,
) {
  const kickoff = state?.kickoff;
  if (!kickoff?.text) return undefined;
  const sessionOverrides = kickoff.skills?.length ? { sessionOverrides: { skills: kickoff.skills } } : {};
  if (kickoff.hidden) return { ...hiddenKickoffAutoSend(kickoff.text), ...sessionOverrides };
  return {
    text: kickoff.text,
    displayText: kickoff.text,
    onlyWhenEmpty: true as const,
    ...sessionOverrides,
  };
}

/** Navigate to a fresh chat with `agentId` and auto-send `prompt` on arrival. */
export function navigateToChatKickoff(
  navigate: NavigateFunction,
  prompt: string,
  agentId?: string,
  options: ChatKickoffOptions = {},
): void {
  const sessionKey = options.sessionKey ?? createChatKickoffSessionKey(agentId);
  const path = `/chat/${sessionKey.split(":").join("/")}`;
  const state: ChatKickoffState = {
    kickoff: {
      text: prompt,
      ...(options.hidden ? { hidden: true } : {}),
      ...(options.skills?.length ? { skills: [...options.skills] } : {}),
      ...(options.starterId ? { starterId: options.starterId } : {}),
      ...(options.picture ? { picture: options.picture } : {}),
    },
  };
  navigate(path, { state });
}
