import { afterEach, describe, expect, it, vi } from "vitest";

import { createFilesSearchTool } from "../../easyclaw/src/agents/tools/files-search.js";
import { createPanelCommandTool } from "../../easyclaw/src/agents/tools/panel-command.js";
import { createPreviewUrlTool } from "../../easyclaw/src/agents/tools/preview-url.js";
import { toolErrorResult } from "../../easyclaw/src/agents/tools/registry/tool-result.js";

function textPayload(result: { content: Array<{ text: string }> }) {
  return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("plugin tool result contracts", () => {
  it("returns every preview_url consumer field in the result payload", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response("", { status: 200 })),
    );

    const result = await createPreviewUrlTool().execute("preview-1", {
      url: "https://example.test/app",
      mode: "standard",
      workspaceId: "workspace-1",
      cacheBust: true,
    });

    expect(textPayload(result)).toMatchObject({
      action: "preview_url",
      url: "https://example.test/app",
      mode: "standard",
      workspaceId: "workspace-1",
      cacheBust: true,
      embeddable: true,
    });
  });

  it("returns every panel_command consumer field in the result payload", async () => {
    const result = await createPanelCommandTool().execute("panel-1", {
      command: "panel.open",
      tool: "forge",
      domains: ["content"],
      templateIds: ["blog-writer"],
    });

    expect(textPayload(result)).toMatchObject({
      action: "panel_command",
      command: "panel.open",
      tool: "forge",
      domains: ["content"],
      templateIds: ["blog-writer"],
    });
  });

  it("marks JSON tool errors in details", () => {
    const result = toolErrorResult("missing_target", "A target is required.");

    expect(result.details).toEqual({
      status: "error",
      error: "missing_target",
      message: "A target is required.",
    });
    expect(textPayload(result)).toEqual(result.details);
  });

  it("marks files_search string errors in details without changing their text", async () => {
    const result = await createFilesSearchTool("agent-1").execute("search-1", {});

    // The tool's return type still has a bare-string arm; this case is about the
    // structured one, so say which arm rather than read through the union.
    if (typeof result === "string") throw new Error(`expected a structured result, got ${result}`);
    expect(result.content[0]?.text).toBe("files_search: error | keywords required");
    expect(result.details).toEqual({
      status: "error",
      error: "missing_keywords",
      message: "keywords required",
    });
  });
});
