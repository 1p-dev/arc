import { readFileSync, readdirSync } from "node:fs";
import { relative, resolve } from "node:path";

import { describe, expect, it } from "vitest";

const SOURCE_ROOT = resolve(process.cwd(), "src");
const EXCLUDED_FILES = new Set([
  "contexts/ProjectContext.tsx",
  "lib/project-scope.ts",
]);

const APPROVED_SELECTED_PROJECT_ID_READERS = [
  "components/ConnectStorageButton.tsx",
  "components/CreateAgentModal.tsx",
  "components/OperatorInbox.tsx",
  "components/ProjectScopedEmptyState.tsx",
  "components/WorkspaceRemotePanel.tsx",
  "components/agent-memory/AgentMemoryAccess.tsx",
  "components/assistant-ui/AgentRuntimeProvider.tsx",
  "components/assistant-ui/thread/ChatHeaderControls.tsx",
  "components/assistant-ui/thread/activity.tsx",
  "components/cron/FlowTriggersSection.tsx",
  "components/dashboard/RecentChatsList.tsx",
  "components/dashboard/RecentMessagesList.tsx",
  "components/flowdown/useFlowdownLintAndCaps.ts",
  "components/sessions/raw-sessions.tsx",
  "components/settings/VaultAccessPanels.tsx",
  "components/settings/VaultItemDetails.tsx",
  "components/settings/VaultSection.tsx",
  "components/setup/ProviderSetupScreen.tsx",
  "components/sidebar/recent-chats/SidebarRecentChats.tsx",
  "components/sidebar/recent-chats/useChatSelectionGestures.ts",
  "components/workspace/CloudFolderModal.tsx",
  "components/workspace/CloudFoldersDialog.tsx",
  "components/workspace/WorkspaceRemoteBar.tsx",
  "contexts/SessionContext.tsx",
  "hooks/useAdoptChatProject.ts",
  "hooks/useAutomationsFeed.ts",
  "hooks/useProjectAwareNavigate.ts",
  "hooks/useProjectLinks.ts",
  "hooks/useVoiceCredentials.ts",
  "pages/ActiveAgents.tsx",
  "pages/Activity.tsx",
  "pages/AgentDetail.tsx",
  "pages/Agents.tsx",
  "pages/Contacts.tsx",
  "pages/CronJobs.tsx",
  "pages/FlowRuns.tsx",
  "pages/Index.tsx",
  "pages/JobSelector.tsx",
  "pages/Memories.tsx",
  "pages/Search.tsx",
  "pages/Trash.tsx",
  "pages/Voice.tsx",
  "pages/WorkspaceFiles.tsx",
  "pages/WorkspaceSelector.tsx",
  "pages/Workspaces.tsx",
  "pages/backups/ProjectScopePicker.tsx",
  "pages/flows/FlowLibraryTable.tsx",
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
});
