import { parseAgentIdFromKey } from "@/contexts/SessionContext";
import type { HarnessPoolView } from "@/gateway/harnessPool";
import type { AgentExecutionKind } from "@/lib/agentExecutionKind";
import { useChatHarness } from "@/lib/harness-chat";
import { useAgentList } from "@/monitors/hooks";
import { harnessTransportMode } from "@/pages/admin/harnesses/model";

/**
 * Whether a chat on a coding harness keeps the choice of its account pool: an ordinary agent's does, since the runtime
 * reads the chat's own pool for every request (`gateway/harness-pool/pool.ts`). A coder's pool is set in Admin >
 * Harnesses. On a harness with its own sign-in no pool pays, so there is nothing to choose.
 */
export function harnessChatChoosesPool(chat: {
  harness: string | null;
  /** The agent's kind as the roster gives it; an agent it doesn't describe counts as a coder. */
  agentKind: AgentExecutionKind | undefined;
  view?: Pick<HarnessPoolView, "transportMode"> | null;
}): boolean {
  return (
    chat.harness !== null &&
    chat.agentKind === "embedded" &&
    harnessTransportMode(chat.harness, chat.view) === "endpoint-routed"
  );
}

/** `harnessChatChoosesPool` for a started chat whose harness the caller already knows. */
export function useChoosesPoolOn(
  harness: string | null,
  sessionKey: string | null | undefined,
  view?: Pick<HarnessPoolView, "transportMode"> | null,
): boolean {
  const agents = useAgentList();
  const agentId = harness && sessionKey ? parseAgentIdFromKey(sessionKey) : null;
  const agentKind = agents.find((agent) => agent.id === agentId)?.executionKind;
  return harnessChatChoosesPool({ harness, agentKind, view });
}

/** `harnessChatChoosesPool` for a chat by its session key, from its record and the roster. */
export function useHarnessChatChoosesPool(sessionKey: string | null): boolean {
  return useChoosesPoolOn(useChatHarness(sessionKey), sessionKey);
}
