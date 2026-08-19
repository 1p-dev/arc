import { readFileSync, readdirSync } from "node:fs";
import { relative, resolve } from "node:path";

import { describe, expect, it } from "vitest";

const SOURCE_ROOT = resolve(process.cwd(), "src");
const EXCLUDED_FILES = new Set([
  "contexts/ProjectContext.tsx",
  "lib/project-scope.ts",
]);

const APPROVED_SELECTED_PROJECT_ID_READERS = [
  "components/OperatorInbox.tsx",
  "components/agent-memory/AgentMemoryAccess.tsx",
  "components/assistant-ui/thread/ChatHeaderControls.tsx",
  "components/assistant-ui/thread/activity.tsx",
  "components/flowdown/useFlowdownLintAndCaps.ts",
  "components/settings/VaultAccessPanels.tsx",
  "components/settings/VaultItemDetails.tsx",
  "components/settings/VaultSection.tsx",
  "hooks/useAdoptChatProject.ts",
  "hooks/useProjectAwareNavigate.ts",
  "pages/AgentDetail.tsx",
  "pages/CronJobs.tsx",
  "pages/Index.tsx",
  "pages/backups/ProjectScopePicker.tsx",
] as const;

const PROJECT_SCOPE_READERS = [
  "components/dashboard/DashboardHome.tsx",
  "components/dashboard/RecentChatsList.tsx",
  "components/dashboard/RecentMessagesList.tsx",
  "components/sessions/raw-sessions.tsx",
  "pages/Activity.tsx",
  "pages/Contacts.tsx",
  "pages/Memories.tsx",
  "pages/Trash.tsx",
  "pages/WorkspaceFiles.tsx",
  "pages/WorkspaceSelector.tsx",
  "pages/Workspaces.tsx",
] as const;

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.(?:ts|tsx)$/.test(entry.name) ? [path] : [];
  });
}

describe("selectedProjectId call-site tripwire", () => {
  it("requires every production reader to be reviewed explicitly", () => {
    const readers = sourceFiles(SOURCE_ROOT)
      .map((path) => ({
        path,
        relativePath: relative(SOURCE_ROOT, path).replaceAll("\\", "/"),
      }))
      .filter(({ relativePath }) => !relativePath.startsWith("test/"))
      .filter(({ relativePath }) => !EXCLUDED_FILES.has(relativePath))
      .filter(({ path }) => /\bselectedProjectId\b/.test(readFileSync(path, "utf8")))
      .map(({ relativePath }) => relativePath)
      .sort();

    expect(readers).toEqual([...APPROVED_SELECTED_PROJECT_ID_READERS].sort());
  });

  it.each(PROJECT_SCOPE_READERS)("keeps %s on the resolved ProjectContext read API", (relativePath) => {
    const text = readFileSync(resolve(SOURCE_ROOT, relativePath), "utf8");
    expect(text).toContain("scopeProjectId");
    expect(text).toMatch(/\bready\b|projectScopeReady/);
    expect(text).not.toMatch(/\bselectedProjectId\b/);
  });
});
