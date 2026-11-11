import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readAgentToolAllowlist, readAgentToolPolicySync } from "./allowlist.js";
import { loadTools } from "./session-loaded-tools.js";
import { createToolsLoadTool } from "./tools-load.js";

/**
 * `tools_load` and the teammate pair. A coding agent holds `teammate_send` in
 * place of `teammate` (teammate-tools.ts), while the texts it reads still say
 * `teammate`: the arc skills, the tool list in its prompt. So the load it then
 * asks for must tell it which tool it has, in one step, instead of sending a
 * background worker to an operator who has nothing to add. And the `arc`
 * toolset, which names both so that one load equips either kind of agent, must
 * load the one each agent holds without a word about the other.
 */

vi.mock("./session-loaded-tools.js", () => ({ loadTools: vi.fn(), getLoadedTools: vi.fn(() => []) }));
vi.mock("./allowlist.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./allowlist.js")>()),
  readAgentToolAllowlist: vi.fn(),
  readAgentToolPolicySync: vi.fn(),
}));

const mockedLoadTools = vi.mocked(loadTools);
const mockedAllowlist = vi.mocked(readAgentToolAllowlist);
const ARC_REST = ["journal", "oc_subagents", "timer", "pins"];
const CODER = new Set(["tools_load", "read", ...ARC_REST, "teammate_send"]);
const MANAGER = new Set(["tools_load", "read", ...ARC_REST, "teammate"]);

async function load(agentId: string, args: { tools?: string[]; toolsets?: string[] }) {
  const tool = createToolsLoadTool(`agent:${agentId}:aa:pair`, agentId, true);
  return (await tool.execute("call", args)) as Record<string, unknown>;
}

describe("tools_load and the teammate pair", () => {
  beforeEach(() => {
    vi.mocked(readAgentToolPolicySync).mockReturnValue({ profile: "coding" });
    mockedLoadTools.mockImplementation(async (_agent, _session, names) => ({ added: [...names], alreadyPresent: [] }));
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("tells a coding agent that asks for teammate to use teammate_send, which it holds in its place", async () => {
    mockedAllowlist.mockResolvedValue(CODER);
    const result = await load("coder", { tools: ["teammate"] });
    expect(result).toMatchObject({ status: "error", error: "unavailable_for_agent" });
    expect(result.message).toContain("use teammate_send, which this agent holds in its place");
    expect(result.message).toContain("teammate_send(sessionKey or label, message)");
    expect(result.message).not.toContain("ask the operator");
    expect(mockedLoadTools).not.toHaveBeenCalled();
  });

  it("says so beside the tools it does load", async () => {
    mockedAllowlist.mockResolvedValue(CODER);
    const result = await load("coder", { tools: ["read", "teammate"] });
    expect(result).toMatchObject({ status: "ok", loaded: ["read"] });
    expect(result.unavailableTools).toBeUndefined();
    expect(result.message).toContain("NOTE: teammate is not in your role's tool policy: use teammate_send");
    expect(result.message).not.toContain("ask the operator");
  });

  it("equips a coding agent from the arc toolset with teammate_send, and says nothing of teammate", async () => {
    mockedAllowlist.mockResolvedValue(CODER);
    const result = await load("coder", { toolsets: ["arc"] });
    expect(result).toMatchObject({ status: "ok", loaded: [...ARC_REST, "teammate_send"] });
    expect(result.unavailableTools).toBeUndefined();
    expect(result.message).not.toContain("NOT loaded");
    expect(result.message).not.toContain("not in your role's tool policy");
  });

  // No other agent's arc load changes: what it loads, and what it is told.
  it("loads the arc toolset for an agent with teammate exactly as before teammate_send joined it", async () => {
    mockedAllowlist.mockResolvedValue(MANAGER);
    const result = await load("lead", { toolsets: ["arc"] });
    expect(result).toMatchObject({ status: "ok", loaded: ["journal", "teammate", "oc_subagents", "timer", "pins"] });
    expect(result.unavailableTools).toBeUndefined();
    expect(result.message).not.toContain("teammate_send");
    expect(result.message).not.toContain("NOT loaded");
  });

  // THE CONTROL: an agent that holds neither is still sent to the operator.
  it("still sends an agent that holds neither of the pair to the operator", async () => {
    mockedAllowlist.mockResolvedValue(new Set(["tools_load", "read"]));
    const result = await load("support", { tools: ["teammate"] });
    expect(result).toMatchObject({ status: "error", error: "unavailable_for_agent" });
    expect(result.message).toContain("ask the operator to add teammate in Agents > Advanced > Tools");
    expect(result.message).not.toContain("teammate_send");
  });
});
