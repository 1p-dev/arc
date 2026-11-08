import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readAgentToolAllowlist, readAgentToolPolicySync } from "./allowlist.js";
import { loadTools } from "./session-loaded-tools.js";
import { createToolsLoadTool, type ToolsLoadGuides } from "./tools-load.js";

/**
 * A tool named in a load brings its guide skill (agents/skills/pairings/):
 * the payload the model always reads, then the guide as a block of its own.
 * A toolset's tools bring none, and a load with nothing to send is unchanged.
 */

vi.mock("./session-loaded-tools.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-loaded-tools.js")>()),
  loadTools: vi.fn(),
}));
vi.mock("./allowlist.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./allowlist.js")>()),
  readAgentToolAllowlist: vi.fn(),
  readAgentToolPolicySync: vi.fn(),
}));

const SESSION = "agent:main:aa:guides";
type Result = Record<string, unknown> & { content?: Array<{ type: string; text: string }>; guideText?: string };

function setup(guide: { text: string } | null) {
  const asked: string[][] = [];
  const guides: ToolsLoadGuides = {
    workspaceDir: "/ws",
    deliverGuides: async (ctx, tools) => {
      expect(ctx).toEqual({ agentId: "main", sessionKey: SESSION, workspaceDir: "/ws" });
      asked.push([...tools]);
      return tools.length > 0 ? guide : null;
    },
  };
  const tool = createToolsLoadTool(SESSION, "main", true, undefined, guides);
  const load = async (params: Record<string, unknown>) => (await tool.execute("call", params)) as Result;
  return { load, asked };
}

describe("tools_load sends the guides of the tools it was asked for", () => {
  beforeEach(() => {
    vi.mocked(readAgentToolAllowlist).mockResolvedValue(null);
    vi.mocked(readAgentToolPolicySync).mockReturnValue({ profile: "full" });
    vi.mocked(loadTools).mockImplementation(async (_agent, _session, names) => ({
      added: [...names],
      alreadyPresent: [],
    }));
  });
  afterEach(() => vi.clearAllMocks());

  it("adds the guide after the payload, keeping the load's marker on the result", async () => {
    const { load, asked } = setup({ text: "## Guide for web_fetch: the web-tools skill\n\nbody" });
    const result = await load({ tools: ["web_fetch"] });
    expect(asked).toEqual([["web_fetch"]]);
    expect(result.addedToolNames).toEqual(["web_fetch"]);
    expect(result.content).toHaveLength(2);
    expect(JSON.parse(result.content![0].text)).toMatchObject({ status: "ok", loaded: ["web_fetch"] });
    expect(result.content![1].text).toContain("## Guide for web_fetch");
    expect(result.guideText).toBe(result.content![1].text);
  });

  it("asks for no guide for a toolset's tools", async () => {
    const { load, asked } = setup({ text: "never" });
    const result = await load({ toolsets: ["audio"] });
    expect(asked).toEqual([[]]);
    expect(result.content).toBeUndefined();
  });

  it("still sends a guide when the named tool was already loaded (after a compaction the record is empty)", async () => {
    vi.mocked(loadTools).mockResolvedValue({ added: [], alreadyPresent: ["web_fetch"] });
    const { load, asked } = setup({ text: "## Guide for web_fetch" });
    const result = await load({ tools: ["web_fetch"] });
    expect(asked).toEqual([["web_fetch"]]);
    expect(result.content?.[1]?.text).toBe("## Guide for web_fetch");
  });

  it("leaves the result as it was when there is no guide to send", async () => {
    const { load } = setup(null);
    const result = await load({ tools: ["web_fetch"] });
    expect(result.content).toBeUndefined();
    expect(result).toMatchObject({ status: "ok", loaded: ["web_fetch"] });
  });
});
