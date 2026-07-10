export const SIDEBAR_HIDDEN_KEY_FRAGMENTS = [":subagent:", ":flowdown:", ":cron:"];

export const SIDEBAR_ALLOWED_HIDDEN_KEY_FRAGMENTS = [":subagent:a2a-", ":subagent:job-"];

export function isSidebarSessionKeyVisible(sessionKey: string): boolean {
  const explicitlyAllowed = SIDEBAR_ALLOWED_HIDDEN_KEY_FRAGMENTS.some((fragment) =>
    sessionKey.includes(fragment),
  );
  if (explicitlyAllowed) return true;
  return !SIDEBAR_HIDDEN_KEY_FRAGMENTS.some((fragment) => sessionKey.includes(fragment));
}
