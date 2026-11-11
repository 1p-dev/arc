import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readAgentToolAllowlist } from "../../agents/tools/policy/allowlist.js";
import { loadTools } from "../../agents/tools/policy/session-loaded-tools.js";
import { recordPluginTool } from "../../agents/tools/registry/catalog.js";
import { __resetMcpToolCatalogueForTest, recordAgentMcpServers } from "../../agents/tools/registry/mcp-catalogue.js";
import { getToolset } from "../../agents/tools/registry/toolsets.js";
import { attachTools } from "./attach.runtime.js";

vi.mock("../../agents/tools/policy/session-loaded-tools.js", () => ({
  loadTools: vi.fn(),
}));

vi.mock("../../agents/tools/policy/allowlist.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/tools/policy/allowlist.js")>()),
  readAgentToolAllowlist: vi.fn(),
}));

const mockedLoadTools = vi.mocked(loadTools);
const mockedAllowlist = vi.mocked(readAgentToolAllowlist);

const OWNER = { agentId: "main", sessionKey: "agent:main:aa:attach", senderIsOwner: true };
const NOT_OWNER = { ...OWNER, senderIsOwner: false };

describe("the hydrated search's tool attach", () => {
  beforeEach(() => {
    recordPluginTool({ name: "web_search", description: "Search the web. Returns a ranked list of pages." });
    recordPluginTool({ name: "oc_cron", description: "Schedule work." });
    recordPluginTool({ name: "oc_vault_manage", description: "Administer the vault." });
    recordPluginTool({ name: "site_admin", description: "Administer the site." });
    mockedAllowlist.mockResolvedValue(null);
    mockedLoadTools.mockImplementation(async (_agent, _session, names) => ({ added: [...names], alreadyPresent: [] }));
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("attaches a permitted tool with the one-line summary tools_load gives, and loads it into the session", async () => {
    const result = await attachTools(OWNER, ["web_search"]);
    expect(result).toEqual({
      attached: [{ name: "web_search", description: "Search the web." }],
      refused: [],
      alreadyPresent: [],
    });
    expect(mockedLoadTools).toHaveBeenCalledWith("main", "agent:main:aa:attach", ["web_search"]);
  });

  it("refuses an owner-only tool for a run without owner authority, with the reason, and never persists it", async () => {
    const result = await attachTools(NOT_OWNER, ["web_search", "oc_cron"]);
    expect(result.attached.map((tool) => tool.name)).toEqual(["web_search"]);
    expect(result.refused).toHaveLength(1);
    expect(result.refused[0]).toMatchObject({ name: "oc_cron" });
    expect(result.refused[0].reason).toContain("owner-only");
    expect(result.refused[0].reason).toContain("Do not retry");
    expect(mockedLoadTools).toHaveBeenCalledWith("main", "agent:main:aa:attach", ["web_search"]);
  });

  it("treats a run that carries no owner flag as not the owner, and attaches the owner-only tool for the owner", async () => {
    const { senderIsOwner: _flag, ...unflagged } = OWNER;
    expect((await attachTools(unflagged, ["oc_cron"])).refused.map((tool) => tool.name)).toEqual(["oc_cron"]);
    expect(mockedLoadTools).not.toHaveBeenCalled();

    expect((await attachTools(OWNER, ["oc_cron"])).attached.map((tool) => tool.name)).toEqual(["oc_cron"]);
    expect(mockedLoadTools).toHaveBeenCalledWith("main", "agent:main:aa:attach", ["oc_cron"]);
  });

  it("refuses a tool no policy can grant, as excluded by design", async () => {
    const result = await attachTools(OWNER, ["oc_vault_manage"]);
    expect(result.attached).toEqual([]);
    expect(result.refused[0].reason).toContain("excluded by design");
    expect(result.refused[0].reason).toContain("operator UI");
    expect(mockedLoadTools).not.toHaveBeenCalled();
  });

  it("refuses a tool outside the agent's allowlist and says how the operator can add it", async () => {
    mockedAllowlist.mockResolvedValue(new Set(["web_search"]));
    const result = await attachTools(OWNER, ["web_search", "site_admin"]);
    expect(result.attached.map((tool) => tool.name)).toEqual(["web_search"]);
    expect(result.refused[0]).toMatchObject({ name: "site_admin" });
    expect(result.refused[0].reason).toContain("tool policy");
    expect(result.refused[0].reason).toContain("ask the operator to add site_admin");
  });

  it("refuses an unregistered name and resolves an unprefixed one to the registered tool", async () => {
    const result = await attachTools(OWNER, ["cron", "no_such_tool"]);
    expect(result.attached.map((tool) => tool.name)).toEqual(["oc_cron"]);
    expect(result.refused).toEqual([
      { name: "no_such_tool", reason: expect.stringContaining("not a registered tool") },
    ]);
  });

  it("attaches the tools of a toolset id through the same gates", async () => {
    const toolset = getToolset("project-set")!;
    mockedAllowlist.mockResolvedValue(new Set(toolset.tools.slice(0, 1)));
    const result = await attachTools(OWNER, ["project-set"]);
    expect(result.attached.map((tool) => tool.name)).toEqual(toolset.tools.slice(0, 1));
    expect(result.refused.map((tool) => tool.name)).toEqual(toolset.tools.slice(1));
  });

  // The arc toolset names teammate and teammate_send, so that one load equips
  // an agent whichever of the two it holds (a coding agent holds the second in
  // place of the first). This is the path a `teammate` start's `tools: ["arc"]`
  // takes, where a refused member is reported to the manager as left out.
  it("attaches the one of the teammate pair the agent holds from a toolset, and refuses nothing for the other", async () => {
    const rest = getToolset("arc")!.tools.filter((name) => name !== "teammate" && name !== "teammate_send");
    mockedAllowlist.mockResolvedValue(new Set([...rest, "teammate_send"]));
    const coder = await attachTools({ ...OWNER, agentId: "coder", sessionKey: "agent:coder:aa:attach" }, ["arc"]);
    expect(coder.attached.map((tool) => tool.name)).toEqual(getToolset("arc")!.tools.filter((n) => n !== "teammate"));
    expect(coder.refused).toEqual([]);

    mockedAllowlist.mockResolvedValue(new Set([...rest, "teammate"]));
    const lead = await attachTools({ ...OWNER, agentId: "lead", sessionKey: "agent:lead:aa:attach" }, ["arc"]);
    expect(lead.attached.map((tool) => tool.name)).toEqual(
      getToolset("arc")!.tools.filter((n) => n !== "teammate_send"),
    );
    expect(lead.refused).toEqual([]);
  });

  it("refuses teammate asked for by name by naming teammate_send, which the agent holds in its place", async () => {
    mockedAllowlist.mockResolvedValue(new Set(["web_search", "teammate_send"]));
    const result = await attachTools(OWNER, ["teammate"]);
    expect(result.attached).toEqual([]);
    expect(result.refused).toEqual([
      { name: "teammate", reason: expect.stringContaining("use teammate_send, which this agent holds in its place") },
    ]);
    expect(result.refused[0].reason).not.toContain("ask the operator");
  });

  it("refuses a tool the store would not take for want of a session entry rather than reporting it attached", async () => {
    mockedLoadTools.mockResolvedValue({ added: [], alreadyPresent: [] });
    const result = await attachTools(OWNER, ["web_search"]);
    expect(result.attached).toEqual([]);
    expect(result.refused).toEqual([{ name: "web_search", reason: expect.stringContaining("no stored entry") }]);
  });

  it("reports a tool the session already had as attached, and names it as already present, not added", async () => {
    // The live attach reads the two apart (live-tool-attach.ts): an added name
    // is announced to the provider as new; an already-present one is only
    // re-revealed where the run's plan declared it.
    mockedLoadTools.mockResolvedValue({ added: ["oc_cron"], alreadyPresent: ["web_search"] });
    const result = await attachTools(OWNER, ["web_search", "oc_cron"]);
    expect(result.attached.map((tool) => tool.name)).toEqual(["web_search", "oc_cron"]);
    expect(result.alreadyPresent).toEqual(["web_search"]);
  });

  it("attaches one of the agent's MCP tools and loads it into the session, and refuses a signed server's to a non-owner", async () => {
    recordAgentMcpServers("main", [
      {
        serverName: "meme",
        ownerOnly: false,
        resident: false,
        tools: [{ name: "publish", description: "Publish a draft so it goes live. Then poll its status." }],
      },
      {
        serverName: "meme-owner",
        ownerOnly: true,
        resident: false,
        tools: [{ name: "set_blocked_tiers", description: "Block tiers." }],
      },
    ]);
    try {
      const owner = await attachTools(OWNER, ["publish", "set_blocked_tiers"]);
      expect(owner.attached).toEqual([
        { name: "publish", description: "Publish a draft so it goes live." },
        { name: "set_blocked_tiers", description: "Block tiers." },
      ]);
      expect(mockedLoadTools).toHaveBeenCalledWith("main", "agent:main:aa:attach", ["publish", "set_blocked_tiers"]);

      const visitor = await attachTools(NOT_OWNER, ["publish", "set_blocked_tiers"]);
      expect(visitor.attached.map((tool) => tool.name)).toEqual(["publish"]);
      expect(visitor.refused).toEqual([{ name: "set_blocked_tiers", reason: expect.stringContaining("owner-only") }]);
      // Another agent's runs listed no such tool, so to it the name is unknown.
      const other = await attachTools({ ...OWNER, agentId: "bay" }, ["publish"]);
      expect(other.refused).toEqual([{ name: "publish", reason: expect.stringContaining("not a registered tool") }]);
    } finally {
      __resetMcpToolCatalogueForTest();
    }
  });

  it("refuses everything when there is no session to attach to, and loads nothing", async () => {
    const result = await attachTools({ agentId: "main", senderIsOwner: true }, ["web_search", "oc_cron"]);
    expect(result.attached).toEqual([]);
    expect(result.refused.map((tool) => tool.name)).toEqual(["web_search", "oc_cron"]);
    expect(mockedLoadTools).not.toHaveBeenCalled();
  });
});
