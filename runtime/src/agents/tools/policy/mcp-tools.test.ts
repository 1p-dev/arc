import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetMcpToolCatalogueForTest, recordAgentMcpServers } from "../registry/mcp-catalogue.js";
import { readAgentToolAllowlist, readAgentToolPolicySync } from "./allowlist.js";
import { agentToolIsOwnerOnly, permittedMcpToolNames, readAgentToolLoadCeiling } from "./mcp-tools.js";

vi.mock("./allowlist.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./allowlist.js")>()),
  readAgentToolAllowlist: vi.fn(),
  readAgentToolPolicySync: vi.fn(),
}));

const mockedAllowlist = vi.mocked(readAgentToolAllowlist);
const mockedPolicy = vi.mocked(readAgentToolPolicySync);

describe("what an agent's policy leaves of its MCP tools", () => {
  it("leaves every one to an unmanaged agent and to a managed one whose allowlist never names them", () => {
    expect(permittedMcpToolNames(["publish", "stats"], { allowlist: null })).toEqual(["publish", "stats"]);
    expect(permittedMcpToolNames(["publish", "stats"], { allowlist: ["read", "exec"] })).toEqual(["publish", "stats"]);
  });

  it("takes the ones the agent denies, and every one under a closed policy", () => {
    expect(permittedMcpToolNames(["publish", "stats"], { allowlist: ["read"], deny: ["stats"] })).toEqual(["publish"]);
    expect(permittedMcpToolNames(["publish"], { allowlist: ["read"], deny: ["*"] })).toEqual([]);
    expect(permittedMcpToolNames(["publish"], { allowlist: new Set<string>() })).toEqual([]);
  });
});

describe("the load ceiling", () => {
  beforeEach(() => {
    recordAgentMcpServers("main", [
      {
        serverName: "meme",
        ownerOnly: true,
        resident: false,
        tools: [
          { name: "publish", description: "Publish a draft." },
          { name: "stats", description: "Read stats." },
        ],
      },
    ]);
    mockedPolicy.mockReturnValue({ deny: ["stats"] });
  });

  afterEach(() => {
    __resetMcpToolCatalogueForTest();
    vi.clearAllMocks();
  });

  it("is the allowlist with the agent's permitted MCP tools on it", async () => {
    mockedAllowlist.mockResolvedValue(new Set(["read"]));
    expect(await readAgentToolLoadCeiling("main")).toEqual(new Set(["read", "publish"]));
  });

  it("stays null for an unmanaged agent, and empty for a closed one", async () => {
    mockedAllowlist.mockResolvedValue(null);
    expect(await readAgentToolLoadCeiling("main")).toBeNull();
    mockedAllowlist.mockResolvedValue(new Set());
    expect(await readAgentToolLoadCeiling("main")).toEqual(new Set());
  });

  it("holds a signed server's tools owner-only for this agent, beside the registry's names", () => {
    expect(agentToolIsOwnerOnly("main")("publish")).toBe(true);
    expect(agentToolIsOwnerOnly("bay")("publish")).toBe(false);
  });
});
