import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  getDefaultConfig,
  getDefaultForceLoadedTools,
  getEffectiveToolsConfig,
  readPromptConfig,
  writePromptConfig,
} from "../../plugin/src/prompt-config.js";
import { createToolsManageTool } from "../../plugin/src/tools/tools-manage.js";

describe("tools_manage", () => {
  let workspace: string;

  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), "easy-tools-manage-"));
  });

  afterEach(() => {
    rmSync(workspace, { recursive: true, force: true });
  });

  it("adds the first forced tool without replacing the role kernel", async () => {
    const result = await createToolsManageTool(workspace, "main").execute(
      "call",
      { action: "force", tool: "web_search" },
    );

    expect(result.status).toBe("ok");
    const saved = await readPromptConfig(workspace);
    expect(saved?.tools.forceLoaded).toEqual(
      [...getDefaultForceLoadedTools("main"), "web_search"].sort(),
    );
    expect(getEffectiveToolsConfig(saved!, "main").forceLoaded).toEqual(
      expect.arrayContaining(["tools_search", "tools_load", "web_search"]),
    );
  });

  it("keeps an existing explicit force list explicit", async () => {
    const config = getDefaultConfig("main");
    config.tools.forceLoaded = ["read"];
    await writePromptConfig(workspace, config);

    const result = await createToolsManageTool(workspace, "main").execute(
      "call",
      { action: "force", tool: "web_search" },
    );

    expect(result.status).toBe("ok");
    const saved = await readPromptConfig(workspace);
    expect(saved?.tools.forceLoaded).toEqual(["read", "web_search"]);
  });

  it("can remove a role-default tool and reset to defaults", async () => {
    const tool = createToolsManageTool(workspace, "main");

    const removed = await tool.execute("call", { action: "remove", tool: "exec" });
    expect(removed.status).toBe("ok");
    const overridden = await readPromptConfig(workspace);
    expect(overridden?.tools.forceLoaded).not.toContain("exec");
    expect(overridden?.tools.forceLoaded).toContain("tools_search");

    const reset = await tool.execute("call", { action: "reset" });
    expect(reset.status).toBe("ok");
    const saved = await readPromptConfig(workspace);
    expect(saved?.tools).toEqual({ forceLoaded: [], hinted: [] });
  });
});
