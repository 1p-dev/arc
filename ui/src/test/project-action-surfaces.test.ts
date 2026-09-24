import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

const GUARDED_SURFACES = [
  "components/ConnectStorageButton.tsx",
  "components/CreateAgentModal.tsx",
  "components/setup/ProviderSetupScreen.tsx",
  "components/voice/VoiceCredentialSetup.tsx",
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
    expect(source("hooks/useVoiceCredentials.ts")).toContain(
      "if (writesDisabled || !writeProjectId)",
    );
    expect(source("components/assistant-ui/AgentRuntimeProvider.tsx")).toContain("!allProjects");
    expect(source("hooks/useAdoptChatProject.ts")).toContain("!enabled || allProjects");
  });
});
