import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetMcpToolCatalogueForTest, recordAgentMcpServers } from "../registry/mcp-catalogue.js";
import { readAgentToolAllowlist, readAgentToolPolicySync } from "./allowlist.js";
import { loadTools } from "./session-loaded-tools.js";
import { createToolsLoadTool } from "./tools-load.js";

/**
 * `tools_load` takes an MCP tool name the agent's runs listed, exactly as it
 * takes a registry tool: through the same gates, into the session's
 * `loadedTools`, announced with its own description. The live attach then
 * makes it callable in the running turn (`run/attempt.bundle-mcp-loading.test.ts`).
 */

vi.mock("./session-loaded-tools.js", () => ({ loadTools: vi.fn(), getLoadedTools: vi.fn(() => []) }));
vi.mock("./allowlist.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./allowlist.js")>()),
  readAgentToolAllowlist: vi.fn(),
  readAgentToolPolicySync: vi.fn(),
}));

const mockedLoadTools = vi.mocked(loadTools);
const mockedAllowlist = vi.mocked(readAgentToolAllowlist);
const mockedPolicy = vi.mocked(readAgentToolPolicySync);
const SESSION = "agent:main:aa:mcp-load";

async function load(names: string[], isOwner = true) {
  const tool = createToolsLoadTool(SESSION, "main", isOwner);
  return (await tool.execute("call", { tools: names })) as Record<string, unknown>;
}

describe("tools_load and an agent's MCP tools", () => {
  beforeEach(() => {
    recordAgentMcpServers("main", [
      {
        serverName: "meme",
        ownerOnly: false,
        resident: false,
        tools: [
          { name: "publish", description: "Publish a draft so it goes live." },
          { name: "stats", description: "Read a meme's stats." },
        ],
      },
      {
        serverName: "meme-owner",
        ownerOnly: true,
        resident: false,
        tools: [{ name: "set_blocked_tiers", description: "Block tiers." }],
      },
    ]);
    // Main is managed: its allowlist names registry tools and never an MCP tool.
    mockedAllowlist.mockResolvedValue(new Set(["tools_load", "read"]));
    mockedPolicy.mockReturnValue({ profile: "full" });
    mockedLoadTools.mockImplementation(async (_agent, _session, names) => ({ added: [...names], alreadyPresent: [] }));
  });

  afterEach(() => {
    __resetMcpToolCatalogueForTest();
    vi.clearAllMocks();
  });

  it("loads one into the session and announces it with its description, for live attach to add", async () => {
    const result = await load(["publish"]);
    expect(result).toMatchObject({ status: "ok", loaded: ["publish"], addedToolNames: ["publish"] });
    expect(result.message).toContain("- publish: Publish a draft so it goes live.");
    expect(mockedLoadTools).toHaveBeenCalledWith("main", SESSION, ["publish"]);
  });

  it("refuses one the agent's policy denies, as out of policy, and persists nothing", async () => {
    mockedPolicy.mockReturnValue({ profile: "full", deny: ["stats"] });
    const result = await load(["stats"]);
    expect(result).toMatchObject({ status: "error", error: "unavailable_for_agent" });
    expect(mockedLoadTools).not.toHaveBeenCalled();
  });

  it("refuses a signed server's tool to a run without owner authority", async () => {
    const result = await load(["set_blocked_tiers"], false);
    expect(result).toMatchObject({ status: "error", error: "owner_only" });
    expect(mockedLoadTools).not.toHaveBeenCalled();
    expect(await load(["set_blocked_tiers"], true)).toMatchObject({ status: "ok", loaded: ["set_blocked_tiers"] });
  });

  it("does not know a name no run of this agent listed", async () => {
    __resetMcpToolCatalogueForTest();
    const result = await load(["publish"]);
    expect(result).toMatchObject({ status: "ok", loaded: [], unknownTools: ["publish"] });
    expect(mockedLoadTools).toHaveBeenCalledWith("main", SESSION, []);
  });
});
