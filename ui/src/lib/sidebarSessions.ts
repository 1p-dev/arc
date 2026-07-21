import { ENGRAM_AGENT_ID } from "@/lib/agent-detail-policy";

export const SIDEBAR_HIDDEN_AGENTS = ["passthrough", ENGRAM_AGENT_ID];

export const SIDEBAR_HIDDEN_KEY_FRAGMENTS = [":subagent:", ":flowdown:", ":cron:"];

export const SIDEBAR_ALLOWED_HIDDEN_KEY_FRAGMENTS = [":subagent:a2a-", ":subagent:job-"];

export function isSidebarSessionKeyVisible(sessionKey: string): boolean {
  const explicitlyAllowed = SIDEBAR_ALLOWED_HIDDEN_KEY_FRAGMENTS.some((fragment) =>
    sessionKey.includes(fragment),
  );
  if (explicitlyAllowed) return true;
  return !SIDEBAR_HIDDEN_KEY_FRAGMENTS.some((fragment) => sessionKey.includes(fragment));
}

export function isSidebarSessionVisible(
  sessionKey: string,
  agentId: string | null | undefined,
): boolean {
  const indexedAgentId = agentId ?? /^agent:([^:]+):/.exec(sessionKey)?.[1];
  if (indexedAgentId && SIDEBAR_HIDDEN_AGENTS.includes(indexedAgentId)) return false;
  return isSidebarSessionKeyVisible(sessionKey);
}
