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
} from "../../runtime/src/agents/prompt-config/config.js";
import { createToolsManageTool } from "../../runtime/src/agents/tools/tools-manage.js";
import { getTool, recordPluginTool } from "../../runtime/src/agents/tools/registry/catalog.js";
import { listToolsets } from "../../runtime/src/agents/tools/registry/toolsets.js";

describe("tools_manage", () => {
  let workspace: string;

  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), "player-one-tools-manage-"));
    recordPluginTool({ name: "web_search", description: "Search the web" });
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
    expect(saved?.tools?.forceLoaded).toEqual(
      [...getDefaultForceLoadedTools("main"), "web_search"].sort(),
    );
    // 2026-11-07 (Frank): the role kernel is context_search, tools_load and
    // skills_load (`tools_search` left it), and the lean kernel adds nothing
    // universal, so the stored list reads back exactly as saved.
    expect(getEffectiveToolsConfig(saved!, "main").forceLoaded).toEqual([
      "context_search",
      "skills_load",
      "tools_load",
      "web_search",
    ]);
  });

  it("keeps an existing explicit force list explicit", async () => {
    // `tools` is optional on PromptConfig -- a config read off disk may not
    // carry one -- so the explicit list is written as a whole block. The main
    // default's is `{ forceLoaded: [], hinted: [] }`, so this is the same
    // config the mutation used to produce.
    const config = getDefaultConfig("main");
    config.tools = { forceLoaded: ["read"], hinted: [] };
    await writePromptConfig(workspace, config);

    const result = await createToolsManageTool(workspace, "main").execute(
      "call",
      { action: "force", tool: "web_search" },
    );

    expect(result.status).toBe("ok");
    const saved = await readPromptConfig(workspace);
    expect(saved?.tools?.forceLoaded).toEqual(["read", "web_search"]);
  });

  it("can remove a role-default tool and reset to defaults", async () => {
    const tool = createToolsManageTool(workspace, "main");

    // `exec` stopped being a role default on 2026-11-07 (the lean kernel), so
    // the role-default tool removed here is `skills_load`, one of the three the
    // kernel does hold; the other two stay. Plugin tools such as it are not in
    // this unit test's registry, and tools_manage refuses an unregistered name.
    recordPluginTool({ name: "skills_load", description: "Load a skill" });
    const removed = await tool.execute("call", { action: "remove", tool: "skills_load" });
    expect(removed.status).toBe("ok");
    const overridden = await readPromptConfig(workspace);
    expect(overridden?.tools?.forceLoaded).not.toContain("skills_load");
    expect(overridden?.tools?.forceLoaded).toEqual(["context_search", "tools_load"]);

    const reset = await tool.execute("call", { action: "reset" });
    expect(reset.status).toBe("ok");
    const saved = await readPromptConfig(workspace);
    expect(saved?.tools).toEqual({ forceLoaded: [], hinted: [] });
  });

  // Chunk 07 stage two pins (the refusals the first three cases do not reach).
  it("refuses engram before touching the workspace, and asks for a workspace otherwise", async () => {
    const engram: Record<string, any> = await createToolsManageTool(workspace, "engram").execute("call", {
      action: "force",
      tool: "web_search",
    });
    expect(engram).toEqual({
      status: "error",
      error: "protected_system_agent",
      message: "Engram's target-scoped tool surface is fixed.",
    });
    expect(await readPromptConfig(workspace)).toBeNull();

    const noWorkspace: Record<string, any> = await createToolsManageTool(undefined, "main").execute("call", {
      action: "force",
      tool: "web_search",
    });
    expect(noWorkspace).toMatchObject({ status: "error", error: "no_workspace" });
  });

  it("refuses an unregistered tool, an unknown toolset, both arguments at once and neither", async () => {
    const tool = createToolsManageTool(workspace, "main");

    const unregistered: Record<string, any> = await tool.execute("call", { action: "force", tool: "zz_no_such_tool" });
    expect(unregistered).toMatchObject({ status: "error", error: "not_found" });
    expect(unregistered.message).toContain('Tool "zz_no_such_tool" is not registered');
    // 2026-11-07: the hint points at context_search, not tools_search.
    expect(unregistered.message).toContain('Find the correct name with context_search (attach: ["tools"])');
    expect(unregistered.message).not.toContain("tools_search");

    const unknownSet: Record<string, any> = await tool.execute("call", { action: "hint", toolset: "zz-no-such-set" });
    expect(unknownSet).toMatchObject({ status: "error", error: "unknown_toolset" });
    for (const set of listToolsets()) expect(unknownSet.message).toContain(set.id);

    expect(await tool.execute("call", { action: "force", tool: "web_search", toolset: "job-admin" })).toMatchObject({
      status: "error",
      error: "conflicting_arguments",
    });
    expect(await tool.execute("call", { action: "force" })).toMatchObject({
      status: "error",
      error: "missing_argument",
    });
    expect(await readPromptConfig(workspace)).toBeNull();
  });

  it("hint moves a forced tool to the hinted list, and a toolset's unregistered members are reported, not refused", async () => {
    const tool = createToolsManageTool(workspace, "main");
    expect((await tool.execute("call", { action: "force", tool: "web_search" })).status).toBe("ok");

    const hinted: Record<string, any> = await tool.execute("call", { action: "hint", tool: "web_search" });
    expect(hinted).toMatchObject({ status: "ok", action: "hint", target: "tool web_search", applied: ["web_search"] });
    const saved = await readPromptConfig(workspace);
    expect(saved?.tools?.forceLoaded).not.toContain("web_search");
    expect(saved?.tools?.hinted).toContain("web_search");

    const set = listToolsets()[0];
    const result: Record<string, any> = await tool.execute("call", { action: "force", toolset: set.id });
    expect(result).toMatchObject({ status: "ok", target: `toolset ${set.id}`, applied: set.tools });
    expect(result.unregistered ?? []).toEqual(set.tools.filter((name) => !getTool(name)));
    expect((await readPromptConfig(workspace))?.tools?.forceLoaded).toEqual(expect.arrayContaining(set.tools));
  });
});
