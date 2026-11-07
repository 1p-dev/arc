import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readAgentToolAllowlist, readAgentToolPolicySync } from "../../agents/tools/policy/allowlist.js";
import { recordPluginTool } from "../../agents/tools/registry/catalog.js";
import { __resetMcpToolCatalogueForTest, recordAgentMcpServers } from "../../agents/tools/registry/mcp-catalogue.js";
import { catalogueCandidates } from "./catalogue.js";
import { catalogueTools } from "./catalogue.runtime.js";

vi.mock("../../agents/tools/policy/allowlist.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/tools/policy/allowlist.js")>()),
  readAgentToolAllowlist: vi.fn(),
  readAgentToolPolicySync: vi.fn(),
}));

const mockedAllowlist = vi.mocked(readAgentToolAllowlist);
const mockedPolicy = vi.mocked(readAgentToolPolicySync);
const CTX = { agentId: "main" };

describe("the judge's tool catalogue and an agent's MCP tools", () => {
  beforeEach(() => {
    recordPluginTool({ name: "web_search", description: "Search the web." });
    recordAgentMcpServers("main", [
      {
        serverName: "meme",
        about: "Meme hosts small web apps called memes.",
        ownerOnly: false,
        resident: false,
        tools: [
          { name: "publish", description: "Publish a draft so it goes live.", parameters: { type: "object" } },
          { name: "set_blocked_tiers", description: "Block tiers from a meme." },
        ],
      },
      {
        serverName: "always",
        ownerOnly: false,
        resident: true,
        tools: [{ name: "always_on", description: "Rides every turn." }],
      },
    ]);
    mockedAllowlist.mockResolvedValue(new Set(["web_search"]));
    mockedPolicy.mockReturnValue({ alsoAllow: ["web_search"] });
  });

  afterEach(() => {
    __resetMcpToolCatalogueForTest();
    vi.clearAllMocks();
  });

  it("lists them as tool rows whose summary names the server, beside the registry's, under a managed allowlist", async () => {
    const rows = await catalogueTools(CTX);
    const mcp = rows.filter((row) => row.type === "mcp");
    expect(mcp.map((row) => row.path)).toEqual(["publish", "set_blocked_tiers"]);
    expect(mcp[0].rank?.summary).toBe(
      'MCP server "meme": Publish a draft so it goes live. (server: Meme hosts small web apps called memes.)',
    );
    expect(rows.some((row) => row.path === "web_search")).toBe(true);
    // A resident server's tools are on every turn already, so the judge is not offered them.
    expect(rows.some((row) => row.path === "always_on")).toBe(false);
    // The judge reads the summary as the tool candidate's text.
    const [candidate] = catalogueCandidates(mcp.slice(0, 1));
    expect(candidate).toMatchObject({ kind: "tool", id: "publish" });
    expect(candidate.text).toContain('MCP server "meme"');
  });

  it("leaves out the ones the agent denies, and all of them under a closed policy", async () => {
    mockedPolicy.mockReturnValue({ deny: ["set_blocked_tiers"] });
    expect((await catalogueTools(CTX)).filter((row) => row.type === "mcp").map((row) => row.path)).toEqual(["publish"]);
    mockedAllowlist.mockResolvedValue(new Set());
    expect((await catalogueTools(CTX)).filter((row) => row.type === "mcp")).toEqual([]);
  });

  it("lists none for an agent whose runs listed none", async () => {
    expect((await catalogueTools({ agentId: "bay" })).filter((row) => row.type === "mcp")).toEqual([]);
  });
});
