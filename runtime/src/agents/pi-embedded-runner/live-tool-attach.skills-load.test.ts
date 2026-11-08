/**
 * A `skills_load` whose skills declare tools attaches them through the gated
 * attach and answers with `tools_load`'s marker; the live attach reads it, so
 * the tools are callable in the same turn, as a hydrated search's are.
 */
import { describe, expect, it, vi } from "vitest";
import { toToolDefinitions } from "../pi-tool-definition-adapter.js";
import { withDeclaredTools } from "../skills/tools/load.js";
import { createLiveToolAttach } from "./live-tool-attach.js";

type LiveTool = { name: string; execute?: (...args: never[]) => unknown };
type AnyAgentTool = Parameters<typeof toToolDefinitions>[0][number];

function setup(answer: unknown) {
  const panels: LiveTool = { name: "panels", execute: vi.fn(async () => ({ content: [] })) as never };
  const allowedToolNames = new Set(["skills_load"]);
  const loadableToolNames = new Set(["panels"]);
  const attach = createLiveToolAttach<LiveTool>({
    resolveDefs: (names) => (names.includes("panels") ? [panels] : []),
    allowedToolNames,
    loadableToolNames,
    runId: "run-skills-load",
    sessionKey: "agent:main:aa:skills-load",
  });
  const skillsLoad = {
    name: "skills_load",
    label: "Load Skill",
    description: "Load.",
    parameters: { type: "object", properties: {} },
    execute: async () => answer,
  };
  const [definition] = toToolDefinitions([skillsLoad as unknown as AnyAgentTool]);
  const [wrapped] = attach.wrapTools([definition as unknown as LiveTool]);
  const agent = { state: { tools: [wrapped] } };
  attach.setAgent(agent);
  const load = async () =>
    (await (wrapped.execute as (...args: unknown[]) => Promise<unknown>)(
      "call-load",
      { skill: "website-builder" },
      undefined,
      undefined,
      {},
    )) as { addedToolNames?: string[]; content: Array<{ text: string }> };
  return { load, agent, allowedToolNames, loadableToolNames };
}

describe("skills_load with declared tools", () => {
  it("makes the declared tools callable in the same turn", async () => {
    const answer = withDeclaredTools("# Skill: website-builder", {
      attached: [{ name: "panels", description: "Tabs beside the chat." }],
      refused: [],
      alreadyPresent: [],
    });
    const { load, agent, allowedToolNames, loadableToolNames } = setup(answer);

    const result = await load();

    expect(allowedToolNames.has("panels")).toBe(true);
    expect(loadableToolNames.has("panels")).toBe(false);
    expect(agent.state.tools.map((tool) => tool.name)).toEqual(["skills_load", "panels"]);
    expect(result.addedToolNames).toEqual(["panels"]);
  });

  it("leaves the run's tools alone for a load with no declared tools", async () => {
    const { load, agent, allowedToolNames } = setup("# Skill: plain");

    await load();

    expect(allowedToolNames.has("panels")).toBe(false);
    expect(agent.state.tools.map((tool) => tool.name)).toEqual(["skills_load"]);
  });
});
