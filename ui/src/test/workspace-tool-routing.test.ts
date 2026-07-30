import { describe, expect, it } from "vitest";

import { getWorkspaceToolPanelIntent } from "@/components/chat-artifacts/workspace-tool-routing";

describe("workspace tool panel routing", () => {
  it("opens only for tools whose purpose is to show the workspace", () => {
    expect(getWorkspaceToolPanelIntent("workspace_show")).toBe("open");
    expect(getWorkspaceToolPanelIntent("workspace_create")).toBe("open");
  });

  it("signals a write without treating it as an open request", () => {
    expect(getWorkspaceToolPanelIntent("workspace_write_file")).toBe("notify");
  });

  it("ignores unrelated tools", () => {
    expect(getWorkspaceToolPanelIntent("workspace_read_file")).toBeNull();
  });
});
