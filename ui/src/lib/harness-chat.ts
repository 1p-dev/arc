import { useSessionIndexEntry } from "@/gateway/sessionIndexReadCache";
import { parseAgentIdFromKey } from "@/contexts/SessionContext";
import { isAcpHarnessSession } from "@/lib/agent-detail-policy";
import type { AgentExecutionKind } from "@/lib/agentExecutionKind";
import { useAgentList } from "@/monitors/hooks";

/**
 * Whether a chat runs on a coding harness, from what the runtime says rather than from the key's spelling: its
 * catalogue row's `harnessMode` (the runtime stamps it on every ACP chat it opens or starts), or, before the chat has a
 * row (a new chat), the roster's execution kind for its agent, `acp` for a harness agent. A harness brings its own
 * compaction, and pins are not for it (`harness-agent-features.ts`), so Chat settings › This chat leaves those out.
 */
export function isHarnessChat(facts: {
  harnessMode?: string | null;
  agent?: { executionKind?: AgentExecutionKind } | null;
}): boolean {
  return Boolean(facts.harnessMode) || facts.agent?.executionKind === "acp";
}

/** `isHarnessChat` for a chat by its session key, from its catalogue row and the roster. */
export function useIsHarnessChat(sessionKey: string | null | undefined): boolean {
  // The runtime keys every ACP chat `agent:<id>:acp:<uuid>`. A harness agent
  // starting or running on a regular `:aa:` key (e.g. `runOn: "arc"`) runs
  // natively in Arc, so non-`:acp:` keys are never treated as harness chats.
  const acpSession = isAcpHarnessSession(sessionKey);
  const row = useSessionIndexEntry(acpSession ? sessionKey : null);
  const agents = useAgentList();
  const agentId = acpSession && sessionKey ? parseAgentIdFromKey(sessionKey) : undefined;
  const agent = agentId ? agents.find((entry) => entry.id === agentId) : undefined;
  return acpSession && isHarnessChat({ harnessMode: row?.harnessMode ?? null, agent });
}
