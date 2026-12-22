import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

const GUARDED_SURFACES = [
  "components/ConnectStorageButton.tsx",
  "components/CreateAgentModal.tsx",
  "components/setup/ProviderSetupScreen.tsx",
  "components/workspace/CloudFolderModal.tsx",
  "components/workspace/CloudFoldersDialog.tsx",
  "components/workspace/WorkspaceRemoteBar.tsx",
  "components/WorkspaceRemotePanel.tsx",
  "pages/Agents.tsx",
  "pages/Contacts.tsx",
  "pages/WorkspaceSelector.tsx",
] as const;

function source(relativePath: string): string {
  return readFileSync(resolve(process.cwd(), "src", relativePath), "utf8");
}

describe("All-projects action surface tripwire", () => {
  it.each(GUARDED_SURFACES)("keeps %s on the shared accessible guard", (relativePath) => {
    const text = source(relativePath);
    expect(text).toContain("useProjectActionGuard");
    expect(text).toContain("ProjectActionGuardTooltip");
  });

  it("keeps non-visual project writes guarded at their call sites", () => {
    // New-chat project stamping returns early in All projects, before anything is written.
    const runtime = source("components/assistant-ui/AgentRuntimeProvider.tsx");
    const stamp = runtime.slice(runtime.indexOf("const stampNewChatProject"));
    expect(stamp).toMatch(/^const stampNewChatProject = useCallback\(async[^]*?if \([^)]*\ballProjects \|\|[^)]*\)\s*\{\s*return;/);
    expect(stamp.indexOf("allProjects")).toBeLessThan(stamp.indexOf("stampSessionProject"));
    expect(source("hooks/useAdoptChatProject.ts")).toContain("!enabled || allProjects");
  });
});
