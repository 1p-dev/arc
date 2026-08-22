import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loadTools } from "../../plugin/src/tools-visibility.js";
import { recordPluginTool } from "../../plugin/src/tool-registry.js";
import { createToolsLoadTool } from "../../plugin/src/tools/tools-load.js";

vi.mock("../../plugin/src/tools-visibility.js", () => ({
  loadTools: vi.fn(),
}));

// No allowlist: the agent's role policy denies nothing, which is exactly the
// configuration in which the hard exclusion used to be invisible.
vi.mock("../../plugin/src/agent-tool-allowlist.js", () => ({
  readAgentToolAllowlist: () => null,
  policyDeniedRemedy: () => "ask the operator to add it to your role's tool policy.",
}));

const mockedLoadTools = vi.mocked(loadTools);

describe("tools_load and a tool no policy can grant", () => {
  beforeEach(() => {
    recordPluginTool({ name: "oc_vault_manage", description: "Administer the vault" });
    recordPluginTool({ name: "oc_vault", description: "Read vault items" });
    recordPluginTool({ name: "web_search", description: "Search the web" });
    mockedLoadTools.mockResolvedValue({ added: [], alreadyPresent: [] });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("refuses oc_vault_manage as excluded by design rather than reporting a load", async () => {
    const tool = createToolsLoadTool(undefined, undefined, "main", true);

    const result = await tool.execute(
      "call-vault-manage",
      { tools: ["oc_vault_manage"] },
      { sessionKey: "agent:main:aa:hard-excluded", agentId: "main" },
    );

    expect(result).toMatchObject({ status: "error", error: "excluded_by_design" });
    // The remedy that does not exist must not be offered: acting on it sends
    // an operator to make a policy change that can never take effect (#515).
    expect(result.message).not.toContain("ask the operator");
    expect(result.message).toContain("operator UI");
    // Never persisted, so a second call cannot come back `alreadyPresent` for
    // a tool that will never dispatch (#513).
    expect(mockedLoadTools).not.toHaveBeenCalled();
  });

  it("refuses oc_vault for a passthrough agent, which cannot be granted it either", async () => {
    const tool = createToolsLoadTool(undefined, undefined, "passthrough", true);

    const result = await tool.execute(
      "call-vault-passthrough",
      { tools: ["oc_vault"] },
      { sessionKey: "agent:passthrough:aa:hard-excluded", agentId: "passthrough" },
    );

    expect(result).toMatchObject({ status: "error", error: "excluded_by_design" });
    expect(mockedLoadTools).not.toHaveBeenCalled();
  });

  it("loads the rest of the batch and names the excluded tool without loading it", async () => {
    mockedLoadTools.mockResolvedValue({ added: ["web_search"], alreadyPresent: [] });
    const tool = createToolsLoadTool(undefined, undefined, "main", true);

    const result = await tool.execute(
      "call-mixed",
      { tools: ["web_search", "oc_vault_manage"] },
      { sessionKey: "agent:main:aa:hard-excluded-mixed", agentId: "main" },
    );

    expect(result).toMatchObject({ status: "ok", loaded: ["web_search"] });
    expect(result.excludedByDesign).toEqual(["oc_vault_manage"]);
    expect(mockedLoadTools).toHaveBeenCalledWith(
      "main",
      "agent:main:aa:hard-excluded-mixed",
      ["web_search"],
    );
    expect(result.message).toContain("oc_vault_manage");
    expect(result.message).not.toContain("ask the operator");
  });

  it("still grants oc_vault to an ordinary agent", async () => {
    mockedLoadTools.mockResolvedValue({ added: ["oc_vault"], alreadyPresent: [] });
    const tool = createToolsLoadTool(undefined, undefined, "main", true);

    const result = await tool.execute(
      "call-vault-ordinary",
      { tools: ["oc_vault"] },
      { sessionKey: "agent:main:aa:vault-ordinary", agentId: "main" },
    );

    expect(result).toMatchObject({ status: "ok", loaded: ["oc_vault"] });
  });
});
