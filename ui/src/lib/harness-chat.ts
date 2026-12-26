import { useSessionIndexEntry } from "@/gateway/sessionIndexReadCache";
import { parseAgentIdFromKey } from "@/contexts/SessionContext";
import { isAcpHarnessSession } from "@/lib/agent-detail-policy";
import type { AgentExecutionKind } from "@/lib/agentExecutionKind";
import { useAgentList } from "@/monitors/hooks";

/**
 * The coding harness a chat runs on, by its id, from the chat's own record (`harness` on `session_index.get`, runtime
 * `gateway/chat-harness.ts`). Null for a chat on Arc itself, where the record names none, and until it is read. It holds
 * whatever the key's spelling: an ordinary agent's chat on a harness keeps an ordinary key.
 */
export function useChatHarness(sessionKey: string | null | undefined): string | null {
  return useSessionIndexEntry(sessionKey)?.harness ?? null;
}

/**
 * Whether a chat runs on a coding harness, from what the runtime says: the harness its own record names, or, for a chat
 * on a harness agent's key whose record names none yet (a new chat), the roster's execution kind for its agent, `acp`
 * for a harness agent. A harness brings its own compaction, and pins are not for it (`harness-agent-features.ts`), so
 * Chat settings › This chat leaves those out.
 */
export function isHarnessChat(facts: {
  harness?: string | null;
  agent?: { executionKind?: AgentExecutionKind } | null;
}): boolean {
  return Boolean(facts.harness) || facts.agent?.executionKind === "acp";
}

/** `isHarnessChat` for a chat by its session key, from its record and the roster. */
export function useIsHarnessChat(sessionKey: string | null | undefined): boolean {
  const harness = useChatHarness(sessionKey);
  const agents = useAgentList();
  // The agent decides only on an `:acp:` key: a harness agent's chat on an ordinary one (`runOn: "arc"`) runs on Arc.
  const agentId = sessionKey && isAcpHarnessSession(sessionKey) ? parseAgentIdFromKey(sessionKey) : undefined;
  const agent = agentId ? agents.find((entry) => entry.id === agentId) : undefined;
  return isHarnessChat({ harness, agent });
}
