/**
 * The main agent's two-way route to the operator, pinned at the layer that
 * refused it.
 *
 * Live defect (mai, candidate 454128554, 2026-09-05): in a chat with the main
 * agent the model called `tools_load({ tools: ["operator_ask"] })` and the
 * journal recorded the loader's refusal -- the tool was rejected by the agent's
 * tool policy. `operator_ask` was granted to `COORDINATOR_TOOLS` alone
 * (83dacbb), and main's `profile: "full"` does not help: the allowlist reader
 * does not expand a profile, so a plugin tool reaches main only through
 * `alsoAllow`.
 *
 * The reader is fed the REAL group template here (`resolveTools(group)`) rather
 * than a hand-written allowlist, so this fails the moment the template loses the
 * grant -- which is the whole point of pinning it on the loader instead of on the
 * source array alone. Companions: agent-tool-allowlists.test.ts pins the source
 * arrays, agent-tool-allowlist-reader.test.ts pins the reader's output.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loadTools } from "../../runtime/src/agents/tools/policy/session-loaded-tools.js";
import { recordPluginTool } from "../../runtime/src/agents/tools/registry/catalog.js";
import { createToolsLoadTool } from "../../runtime/src/agents/tools/policy/tools-load.js";

vi.mock("../../runtime/src/agents/tools/policy/session-loaded-tools.js", () => ({
  loadTools: vi.fn(),
}));

// The loader reads its ceiling through `readAgentToolAllowlist`, which goes to
// disk. Substitute the real reader driven by the real group template, keyed on
// the agent id (the group names double as the ids, as in the reader's own test).
vi.mock("../../runtime/src/agents/tools/policy/allowlist.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../runtime/src/agents/tools/policy/allowlist.js")>();
  const { resolveTools } = await import("player-one/plugin-sdk/tool-policy");
  return {
    ...actual,
    readAgentToolAllowlist: async (agentId: string) =>
      actual.allowlistFromConfig(
        { agents: { list: [{ id: agentId, tools: resolveTools(agentId as never) }] } },
        agentId,
      ),
  };
});

const mockedLoadTools = vi.mocked(loadTools);

describe("tools_load and the operator's own agent", () => {
  beforeEach(() => {
    recordPluginTool({ name: "operator_ask", description: "Ask the operator and wait for a reply" });
    recordPluginTool({ name: "operator_notify", description: "Tell the operator, one way" });
    mockedLoadTools.mockResolvedValue({ added: [], alreadyPresent: [] });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("attaches operator_ask for a main-group agent instead of refusing it on policy", async () => {
    mockedLoadTools.mockResolvedValue({ added: ["operator_ask"], alreadyPresent: [] });
    const tool = createToolsLoadTool(undefined, "main", true);

    const result: Record<string, any> = await tool.execute(
      "call-operator-ask-main",
      { tools: ["operator_ask"] },
      { sessionKey: "agent:main:aa:operator-ask", agentId: "main" },
    );

    expect(result).toMatchObject({ status: "ok", loaded: ["operator_ask"] });
    expect(result.error).toBeUndefined();
    expect(result.message).not.toContain("tool policy");
    expect(mockedLoadTools).toHaveBeenCalledWith("main", "agent:main:aa:operator-ask", [
      "operator_ask",
    ]);
  });

  it("still attaches it for the coordinator, whose grant this change must not touch", async () => {
    mockedLoadTools.mockResolvedValue({ added: ["operator_ask"], alreadyPresent: [] });
    const tool = createToolsLoadTool(undefined, "coordinator", true);

    const result: Record<string, any> = await tool.execute(
      "call-operator-ask-coordinator",
      { tools: ["operator_ask"] },
      { sessionKey: "agent:coordinator:aa:operator-ask", agentId: "coordinator" },
    );

    expect(result).toMatchObject({ status: "ok", loaded: ["operator_ask"] });
  });

  // The other direction: widening main must not widen the roles the escalation
  // ladder deliberately keeps off the operator channel. A worker asks its
  // coordinator; the refusal it gets is terminal and correctly worded.
  it("keeps refusing it for a worker, which escalates through its coordinator", async () => {
    const tool = createToolsLoadTool(undefined, "worker", true);

    const result: Record<string, any> = await tool.execute(
      "call-operator-ask-worker",
      { tools: ["operator_ask"] },
      { sessionKey: "agent:worker:aa:operator-ask", agentId: "worker" },
    );

    expect(result).toMatchObject({ status: "error", error: "unavailable_for_agent" });
    expect(result.message).toContain("operator_ask");
    expect(mockedLoadTools).not.toHaveBeenCalled();
  });

  // The one-way route is a floor name: it survives every policy, and the grant
  // above is an addition to it, never a replacement.
  it("keeps the one-way route attachable for a worker", async () => {
    mockedLoadTools.mockResolvedValue({ added: ["operator_notify"], alreadyPresent: [] });
    const tool = createToolsLoadTool(undefined, "worker", true);

    const result: Record<string, any> = await tool.execute(
      "call-operator-notify-worker",
      { tools: ["operator_notify"] },
      { sessionKey: "agent:worker:aa:operator-notify", agentId: "worker" },
    );

    expect(result).toMatchObject({ status: "ok", loaded: ["operator_notify"] });
  });
});
