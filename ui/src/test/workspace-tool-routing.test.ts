import { describe, expect, it } from "vitest";

import { getWorkspaceToolPanelIntent } from "@/components/chat-artifacts/workspace-tool-routing";

describe("workspace tool panel routing", () => {
  it("opens nothing from a live event: showing a workspace is a tab the panels tool opens", () => {
    expect(getWorkspaceToolPanelIntent("workspace_show")).toBeNull();
    expect(getWorkspaceToolPanelIntent("workspace_create")).toBeNull();
  });

  it("signals a write without treating it as an open request", () => {
    expect(getWorkspaceToolPanelIntent("workspace_write_file")).toBe("notify");
  });

  it("ignores unrelated tools", () => {
    expect(getWorkspaceToolPanelIntent("workspace_read_file")).toBeNull();
  });
});
