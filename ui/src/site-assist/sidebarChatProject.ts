import { DEFAULT_PROJECT_ID } from "@/monitors/projects";

/**
 * The sidebar chat lives in the Default project, on every page.
 *
 * Every "explain / help / fix" widget opens this one chat — 62 pages register
 * one through `useAssistDefinition`, plus the ad-hoc launchers in
 * `MemorySleepFaults`, `ProjectSkillsPanel`, `ProjectDashboard` and
 * `OperatorInbox`. The project the page happens to be showing must not follow
 * the operator in: a chat that lands in whichever project they were browsing
 * resolves different skills and different knowledge depending on which button
 * was pressed, so the same question becomes answerable two ways. The two
 * project pages in that list are exactly where it would leak.
 *
 * This already holds, but only by omission: `AgentRuntimeProvider` stamps the
 * scoped project onto a new chat only when it generated the session key itself
 * (`stampNewChatProject`, guarded on `!sessionKey`), and the panel supplies its
 * own key, so the row falls through to the `session_index.projectId` column
 * default. True, and undefended — a change to that guard, or to who mints the
 * key, would move every launcher at once and nothing would fail. So state the
 * rule where it can be read and tested instead of inheriting it.
 *
 * An EXISTING chat is never re-stamped. Reopening the panel must resume the
 * conversation as it was, and an operator who has deliberately moved it
 * elsewhere outranks this default.
 */
export type SidebarChatProjectDeps = {
  /** Resolves to null when the session has no index row yet. */
  loadEntry: (sessionKey: string) => Promise<unknown | null>;
  assign: (sessionKey: string, projectId: string) => Promise<void>;
};

export type SidebarChatProjectOutcome = "assigned" | "existing" | "failed";

export async function ensureSidebarChatInDefaultProject(
  deps: SidebarChatProjectDeps,
  sessionKey: string,
): Promise<SidebarChatProjectOutcome> {
  const key = sessionKey.trim();
  if (!key) return "failed";
  let entry: unknown | null;
  try {
    entry = await deps.loadEntry(key);
  } catch {
    // A lookup that cannot answer must not guess. Assigning blind could stamp
    // Default over a chat an operator deliberately moved, and the column
    // default already covers the genuinely-new case.
    return "failed";
  }
  if (entry) return "existing";
  try {
    await deps.assign(key, DEFAULT_PROJECT_ID);
    return "assigned";
  } catch {
    // Never block the panel from opening. The chat still works, and a brand-new
    // row still lands in Default via the column default.
    return "failed";
  }
}
