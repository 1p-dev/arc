import { useEffect, useState } from "react";
import { useChatModelOptional } from "@/contexts/ChatModelContext";
import { isActivePoolUnreadable } from "@/gateway/poolContext";
import type { AgentExecutionKind } from "@/lib/agentExecutionKind";
import { setChatPoolOnScreen } from "@/lib/chat-pool-on-screen";
import { useIsHarnessChat } from "@/lib/harness-chat";
import { useAgentList } from "@/monitors/hooks";
import { DEFAULT_PROJECT_ID } from "@/monitors/projects";

type ChatPoolFacts = Pick<
  NonNullable<ReturnType<typeof useChatModelOptional>>,
  "poolDraft" | "poolContext" | "poolContextOutdated" | "poolRouteFailed" | "blankChatProjectId" | "runOn"
>;

type ChatPlace = {
  /** False for a new chat, which has no key yet. */
  started: boolean;
  /** Whether a started chat runs on a coding harness. */
  onHarness: boolean;
  /** The roster's word on the chat's agent; undefined while it has none. */
  agentKind: AgentExecutionKind | undefined;
};

/**
 * Whether the route's last step, the Default Pool, may not be what pays: a coder falls back to its harness's own pool.
 * An ordinary agent falls back to the Default Pool on a harness too (runtime `harness-pool/effective-pool.ts`).
 */
function mayFallBackToHarnessPool(runOn: string | null, { started, onHarness, agentKind }: ChatPlace): boolean {
  if (agentKind === "embedded") return false;
  if (started) return onHarness;
  return agentKind === undefined || (agentKind === "acp" && runOn !== "arc");
}

/** After a switch of project a new chat keeps the last project's route until the next one answers. */
function isRouteOfOtherProject(chat: ChatPoolFacts): boolean {
  const routed = chat.poolContext.projectPoolPolicy?.projectId ?? DEFAULT_PROJECT_ID;
  return routed !== (chat.blankChatProjectId ?? DEFAULT_PROJECT_ID);
}

/**
 * The pool the chat runs on, from the answer its composer's pool icon already reads, or null when that names none for
 * sure.
 */
export function chatPoolInForce(chat: ChatPoolFacts, place: ChatPlace): string | null {
  const active = chat.poolContext.activePool;
  if (isActivePoolUnreadable(active)) return null;
  if (chat.poolDraft) return chat.poolDraft.poolId;
  if (!active?.exists || chat.poolContextOutdated || chat.poolRouteFailed) return null;
  if (!place.started && isRouteOfOtherProject(chat)) return null;
  return active.source === "default" && mayFallBackToHarnessPool(chat.runOn, place) ? null : active.id;
}

/** Tells the shell which pool the chat on screen runs on. Draws nothing. */
export function ChatPoolOnScreen({ sessionKey }: { sessionKey: string | null }) {
  const [owner] = useState(() => Symbol("chat on screen"));
  const chat = useChatModelOptional();
  const onHarness = useIsHarnessChat(sessionKey);
  const agentKind = useAgentList().find((entry) => entry.id === chat?.agentId)?.executionKind;
  const poolId = chat ? chatPoolInForce(chat, { started: sessionKey !== null, onHarness, agentKind }) : null;
  // New chats have no key to tell them apart: another agent or project makes it another chat.
  const chatId = sessionKey ?? `new:${chat?.agentId ?? ""}:${chat?.blankChatProjectId ?? ""}`;
  useEffect(() => setChatPoolOnScreen(owner, { chat: chatId, poolId }), [owner, chatId, poolId]);
  useEffect(() => () => setChatPoolOnScreen(owner, null), [owner]);
  return null;
}
