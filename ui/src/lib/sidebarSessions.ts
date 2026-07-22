export const SIDEBAR_HIDDEN_AGENTS = ["passthrough"];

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

export function isEngramTerminalSessionChange(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const event = value as { sessionKey?: unknown; phase?: unknown };
  const engramSleepPrefix = "agent:engram:sleep:";
  return (
    typeof event.sessionKey === "string" &&
    event.sessionKey.startsWith(engramSleepPrefix) &&
    event.sessionKey.length > engramSleepPrefix.length &&
    (event.phase === "end" || event.phase === "error")
  );
}
