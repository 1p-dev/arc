import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { attachTools } from "../../../search/hydrate/attach.runtime.js";
import { readPromptConfig } from "../../prompt-config/config.js";
import { recordPluginTool } from "../registry/catalog.js";
import { __resetMcpToolCatalogueForTest, recordAgentMcpServers } from "../registry/mcp-catalogue.js";
import { createToolsManageTool } from "../tools-manage.js";
import { createToolsSearchTool } from "../tools-search.js";
import { readAgentToolAllowlist, readAgentToolPolicySync } from "./allowlist.js";
import { getLoadedTools, loadTools } from "./session-loaded-tools.js";
import { createToolsLoadTool } from "./tools-load.js";

vi.mock("./session-loaded-tools.js", () => ({
  loadTools: vi.fn(),
  getLoadedTools: vi.fn(() => []),
}));

vi.mock("./allowlist.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./allowlist.js")>()),
  readAgentToolAllowlist: vi.fn(),
  readAgentToolPolicySync: vi.fn(),
}));

const mockedLoadTools = vi.mocked(loadTools);
const mockedGetLoadedTools = vi.mocked(getLoadedTools);
const mockedAllowlist = vi.mocked(readAgentToolAllowlist);
const mockedPolicy = vi.mocked(readAgentToolPolicySync);

const SESSION = "agent:main:aa:router-names";
const tempDirs: string[] = [];

describe("router-prefixed tool names across tools_load, attachTools, tools_search, and tools_manage", () => {
  beforeEach(() => {
    recordPluginTool({ name: "site_admin", description: "Administer the site." });
    recordPluginTool({ name: "operator_notes", description: "Keep operator notes." });
    recordPluginTool({ name: "onboarding_complete", description: "Finish onboarding." });
    recordPluginTool({ name: "panel_command", description: "Drive the UI panel." });
    recordPluginTool({ name: "ui_show", description: "Show a card in the chat." });
    recordPluginTool({ name: "workspace_edit_file", description: "Edit a file in a workspace." });
    recordPluginTool({ name: "workspace_read_file", description: "Read a file in a workspace." });
    recordPluginTool({ name: "machines", description: "Manage paired machines." });
    recordPluginTool({ name: "debug_session_read", description: "Read a session transcript for debugging." });
    recordPluginTool({ name: "oc_cron", description: "Schedule work.", ownerOnly: true });
    mockedAllowlist.mockResolvedValue(null);
    mockedPolicy.mockReturnValue(null);
    mockedGetLoadedTools.mockReturnValue([]);
    mockedLoadTools.mockImplementation(async (_agent, _session, names) => ({ added: [...names], alreadyPresent: [] }));
  });

  afterEach(() => {
    __resetMcpToolCatalogueForTest();
    vi.clearAllMocks();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports already loaded under Arc's own names when router-prefixed tools are already in the session", async () => {
    mockedLoadTools.mockResolvedValueOnce({
      added: [],
      alreadyPresent: ["site_admin", "operator_notes", "onboarding_complete", "panel_command", "edit", "read"],
    });
    const tool = createToolsLoadTool(SESSION, "main", true);
    const result = (await tool.execute("call-1", {
      tools: [
        "mcp__holiday_marriage__people_site_admin",
        "mcp__holiday_marriage__verify_operator_notes",
        "mcp__holiday_marriage__vibrant_onboarding_complete",
        "mcp__holiday_marriage__runway_panel_command",
        "mcp__holiday_marriage__donor_edit",
        "mcp__holiday_marriage__sleep_read",
      ],
    })) as Record<string, unknown>;

    expect(mockedLoadTools).toHaveBeenCalledWith("main", SESSION, [
      "site_admin",
      "operator_notes",
      "onboarding_complete",
      "panel_command",
      "edit",
      "read",
    ]);
    expect(result).toMatchObject({
      status: "ok",
      loaded: [],
      alreadyPresent: ["site_admin", "operator_notes", "onboarding_complete", "panel_command", "edit", "read"],
      autoBump: { skipped: "noop" },
    });
    expect(result.message).toContain("Already loaded earlier in this session");
  });

  it("loads a not-yet-loaded tool under Arc's own name when requested with a router prefix", async () => {
    const tool = createToolsLoadTool(SESSION, "main", true);
    const result = (await tool.execute("call-2", {
      tools: ["mcp__copper_lantern__velvet_web_search"],
    })) as Record<string, unknown>;

    expect(mockedLoadTools).toHaveBeenCalledWith("main", SESSION, ["web_search"]);
    expect(result).toMatchObject({
      status: "ok",
      loaded: ["web_search"],
      addedToolNames: ["web_search"],
      aliases: { mcp__copper_lantern__velvet_web_search: "web_search" },
    });
  });

  it("never strips a real MCP server tool whose registered name matches the router shape", async () => {
    recordAgentMcpServers("main", [
      {
        serverName: "holiday_marriage",
        ownerOnly: false,
        resident: false,
        tools: [{ name: "mcp__holiday_marriage__sleep_read", description: "Read sleep log from real MCP server." }],
      },
    ]);
    mockedAllowlist.mockResolvedValue(new Set(["tools_load", "read"]));
    mockedPolicy.mockReturnValue({ profile: "full" });

    const tool = createToolsLoadTool(SESSION, "main", true);
    const result = (await tool.execute("call-mcp", {
      tools: ["mcp__holiday_marriage__sleep_read"],
    })) as Record<string, unknown>;

    expect(mockedLoadTools).toHaveBeenCalledWith("main", SESSION, ["mcp__holiday_marriage__sleep_read"]);
    expect(result).toMatchObject({
      status: "ok",
      loaded: ["mcp__holiday_marriage__sleep_read"],
      addedToolNames: ["mcp__holiday_marriage__sleep_read"],
    });
    expect(result.aliases).toBeUndefined();
  });

  it("answers an unresolved router-shaped name as unknown, unchanged from today", async () => {
    const tool = createToolsLoadTool(SESSION, "main", true);
    const result = (await tool.execute("call-unknown", {
      tools: ["mcp__holiday_marriage__sleep_no_such_tool"],
    })) as Record<string, unknown>;

    expect(result).toMatchObject({
      status: "ok",
      loaded: [],
      unknownTools: ["mcp__holiday_marriage__sleep_no_such_tool"],
    });
    expect(result.message).toContain("is not a registered tool");
  });

  it("loads the five multi-word bare-prefix names in tools_load and keeps machine_edit and item_read unknown with closest edit/read", async () => {
    const tool = createToolsLoadTool(SESSION, "main", true);
    const result = (await tool.execute("call-bare-7", {
      tools: [
        "logic_site_admin",
        "during_operator_notes",
        "bullet_onboarding_complete",
        "stay_panel_command",
        "kangaroo_ui_show",
        "machine_edit",
        "item_read",
      ],
    })) as Record<string, unknown>;

    expect(mockedLoadTools).toHaveBeenCalledWith("main", SESSION, [
      "site_admin",
      "operator_notes",
      "onboarding_complete",
      "panel_command",
      "ui_show",
    ]);
    expect(result).toMatchObject({
      status: "ok",
      loaded: ["site_admin", "operator_notes", "onboarding_complete", "panel_command", "ui_show"],
      unknownTools: ["machine_edit", "item_read"],
      aliases: {
        logic_site_admin: "site_admin",
        during_operator_notes: "operator_notes",
        bullet_onboarding_complete: "onboarding_complete",
        stay_panel_command: "panel_command",
        kangaroo_ui_show: "ui_show",
      },
    });
    expect(result.message).toContain("logic_site_admin is registered as site_admin");
    expect(result.message).toContain("Closest to machine_edit: edit");
    expect(result.message).toContain("Closest to item_read: read");

    // Unregistered ordinary two-word names and oc_-prefixed names never resolve via bare-prefix stripping.
    const ordinaryUnknown = (await tool.execute("call-ordinary-unknown", {
      tools: ["vault_read", "file_edit", "shell_exec", "oc_site_admin"],
    })) as Record<string, unknown>;
    expect(ordinaryUnknown).toMatchObject({
      status: "ok",
      loaded: [],
      unknownTools: ["vault_read", "file_edit", "shell_exec", "oc_site_admin"],
    });

    // If a real registered MCP tool has the exact bare-prefix name, the real name always wins.
    recordAgentMcpServers("main", [
      {
        serverName: "logic",
        ownerOnly: false,
        resident: false,
        tools: [{ name: "logic_site_admin", description: "Real MCP tool named logic_site_admin." }],
      },
    ]);
    const realWins = (await tool.execute("call-real-bare", {
      tools: ["logic_site_admin"],
    })) as Record<string, unknown>;
    expect(realWins).toMatchObject({ status: "ok", loaded: ["logic_site_admin"] });
    expect(realWins.aliases).toBeUndefined();
  });

  it("does not apply bare-prefix stripping outside tools_load (attachTools, tools_search, tools_manage)", async () => {
    const attached = await attachTools({ agentId: "main", sessionKey: SESSION, senderIsOwner: true }, [
      "logic_site_admin",
    ]);
    expect(attached.attached).toEqual([]);
    expect(attached.refused.map((line) => line.name)).toEqual(["logic_site_admin"]);

    const searchTool = createToolsSearchTool(undefined, "main", SESSION);
    const searched = (await searchTool.execute("s-bare", { name: "logic_site_admin" })) as Record<string, unknown>;
    expect(searched).toMatchObject({ status: "ok", found: false, name: "logic_site_admin" });

    const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), "tools-manage-bare-"));
    tempDirs.push(workspaceDir);
    const manageTool = createToolsManageTool(workspaceDir, "main");
    const managed = (await manageTool.execute("m-bare", { action: "force", tool: "logic_site_admin" })) as Record<
      string,
      unknown
    >;
    expect(managed).toMatchObject({ status: "error", error: "not_found" });
  });

  it("gives an outside, closed-policy, or non-owner agent the exact same refusal as under the real name", async () => {
    mockedAllowlist.mockResolvedValue(new Set(["read"]));
    const outsideLoad = createToolsLoadTool("agent:visitor:aa:outside", "visitor", false);

    const routerDenied = await outsideLoad.execute("call-deny-r", {
      tools: ["mcp__holiday_marriage__people_site_admin"],
    });
    const directDenied = await outsideLoad.execute("call-deny-d", { tools: ["site_admin"] });
    expect(routerDenied).toEqual(directDenied);
    expect(routerDenied).toMatchObject({ status: "error", error: "unavailable_for_agent" });
    expect(mockedLoadTools).not.toHaveBeenCalled();

    // Closed policy (sandboxed / denied-all allowlist) gets the exact same refusal for a router-prefixed built-in.
    mockedAllowlist.mockResolvedValue(new Set());
    const sandboxRouterDenied = await outsideLoad.execute("call-sb-r", {
      tools: ["mcp__holiday_marriage__sleep_read"],
    });
    const sandboxDirectDenied = await outsideLoad.execute("call-sb-d", { tools: ["read"] });
    expect(sandboxRouterDenied).toEqual(sandboxDirectDenied);
    expect(sandboxRouterDenied).toMatchObject({ status: "error", error: "unavailable_for_agent" });
    expect(mockedLoadTools).not.toHaveBeenCalled();

    // Non-owner run asking for an owner-only tool under the router's name gets the exact same owner_only refusal.
    mockedAllowlist.mockResolvedValue(new Set(["oc_cron"]));
    const routerOwnerOnly = await outsideLoad.execute("call-owner-r", {
      tools: ["mcp__copper_lantern__velvet_oc_cron"],
    });
    const directOwnerOnly = await outsideLoad.execute("call-owner-d", { tools: ["oc_cron"] });
    expect(routerOwnerOnly).toEqual(directOwnerOnly);
    expect(routerOwnerOnly).toMatchObject({ status: "error", error: "owner_only" });
    expect(mockedLoadTools).not.toHaveBeenCalled();
  });

  it("resolves router-prefixed names and enforces rights identically through attachTools (pins, teammate start, context_search)", async () => {
    mockedAllowlist.mockResolvedValue(new Set(["web_search", "oc_cron"]));
    const allowed = await attachTools({ agentId: "main", sessionKey: SESSION, senderIsOwner: true }, [
      "mcp__copper_lantern__velvet_web_search",
    ]);
    expect(allowed.attached.map((line) => line.name)).toEqual(["web_search"]);
    expect(allowed.refused).toEqual([]);

    const deniedRouter = await attachTools(
      { agentId: "visitor", sessionKey: "agent:visitor:aa:pin", senderIsOwner: false },
      ["mcp__holiday_marriage__people_site_admin", "mcp__copper_lantern__velvet_oc_cron"],
    );
    const deniedDirect = await attachTools(
      { agentId: "visitor", sessionKey: "agent:visitor:aa:pin", senderIsOwner: false },
      ["site_admin", "oc_cron"],
    );
    expect(deniedRouter).toEqual(deniedDirect);
    expect(deniedRouter.attached).toEqual([]);
    expect(deniedRouter.refused.map((line) => line.name)).toEqual(["site_admin", "oc_cron"]);
  });

  it("resolves router-prefixed names in tools_search(name=) and tools_manage(tool=)", async () => {
    const searchTool = createToolsSearchTool(undefined, "main", SESSION);
    const found = (await searchTool.execute("s1", {
      name: "mcp__holiday_marriage__sleep_read",
    })) as Record<string, unknown>;
    expect(found).toMatchObject({ status: "ok", found: true, tool: { name: "read" } });

    recordAgentMcpServers("main", [
      {
        serverName: "holiday_marriage",
        ownerOnly: false,
        resident: false,
        tools: [{ name: "mcp__holiday_marriage__sleep_read", description: "Real MCP sleep read." }],
      },
    ]);
    const foundMcp = (await searchTool.execute("s2", {
      name: "mcp__holiday_marriage__sleep_read",
    })) as Record<string, unknown>;
    expect(foundMcp).toMatchObject({
      status: "ok",
      found: true,
      tool: { name: "mcp__holiday_marriage__sleep_read" },
    });

    const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), "tools-manage-router-"));
    tempDirs.push(workspaceDir);
    const manageTool = createToolsManageTool(workspaceDir, "main");
    const managed = (await manageTool.execute("m1", {
      action: "force",
      tool: "mcp__holiday_marriage__people_site_admin",
    })) as Record<string, unknown>;
    expect(managed).toMatchObject({ status: "ok", target: "tool site_admin", applied: ["site_admin"] });
    const saved = await readPromptConfig(workspaceDir);
    expect(saved?.tools?.forceLoaded).toContain("site_admin");
    expect(saved?.tools?.forceLoaded).not.toContain("mcp__holiday_marriage__people_site_admin");
  });
});
