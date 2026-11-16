/**
 * A number, a switch or an object a model sends as text reaches the tool as
 * the type its schema declares.
 *
 * COMPACTION's live check (654c86e9e8): Haiku 5.5 and Sonnet 5.5 sent `"50"`,
 * `"true"` and `"{\"percent\": 50}"`, and the runner refused each call,
 * because its own conversion skips @sinclair/typebox schemas, which every
 * Player One tool's is. The fix reads them in the one check every model call
 * passes (`tools/tool-argument-coercion.ts`). These drive the real runner
 * (`agentLoop`) over the real adapter with real tools: sessions_list and
 * agents_list run their own bodies against stand-ins for the gateway and the
 * registry, and exec's body is a recorder, so nothing is spawned.
 */
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import type { AgentRegistryRecord } from "./agent-registry.js";
import { createExecTool } from "./bash-tools.exec.js";
import { runOneToolCall, toolResultText } from "./test-helpers/faux-tool-call.js";
import { createAgentsListTool } from "./tools/agents-list-tool.js";
import { jsonResult } from "./tools/common.js";
import { createSessionsListTool } from "./tools/sessions-list-tool.js";
import { TOOL_ARGUMENT_REFUSAL_CODE } from "./tools/tool-arguments.js";

type GatewayRequest = { method: string; params: Record<string, unknown> };

/** sessions_list with its own body, asking a gateway stand-in that has no sessions. */
function sessionsList(): { tool: AgentTool; requests: GatewayRequest[] } {
  const requests: GatewayRequest[] = [];
  const tool = createSessionsListTool({
    agentSessionKey: "agent:main:main",
    config: {} as PlayerOneConfig,
    callGateway: (async (request: GatewayRequest) => {
      requests.push(request);
      return { sessions: [], path: "/state/sessions.json", total: 0 };
    }) as never,
  });
  return { tool, requests };
}

describe("sessions_list called with its numbers and a switch as text", () => {
  it("runs, and asks the gateway for the numbers and the switch", async () => {
    const { tool, requests } = sessionsList();

    // The instance scope, so the listing asks the gateway whatever this caller has below it.
    const result = await runOneToolCall(tool, {
      scope: "instance",
      search: "deploy",
      limit: "5",
      skip: "2",
      regex: "true",
    });

    expect(result.isError).toBe(false);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.params).toMatchObject({ search: "deploy", limit: 5, skip: 2, regex: true });
  });

  // A reproduction of the defect, not a pin of pi-ai: if an upgrade makes this
  // fail, the runner converts these schemas itself; check whether the reading
  // in tool-argument-coercion.ts is still needed before removing either.
  it("was refused by the runner's own check alone (the defect)", () => {
    const { tool } = sessionsList();

    expect(() =>
      validateToolArguments(
        { name: tool.name, description: tool.description, parameters: tool.parameters },
        { type: "toolCall", id: "c", name: tool.name, arguments: { limit: "5" } },
      ),
    ).toThrow(/limit/);
  });

  it("still refuses a limit that is not a number, before the tool runs", async () => {
    const { tool, requests } = sessionsList();

    const result = await runOneToolCall(tool, { limit: "lots" });

    expect(result.isError).toBe(true);
    expect(toolResultText(result)).toContain(TOOL_ARGUMENT_REFUSAL_CODE);
    expect(toolResultText(result)).toContain("limit");
    expect(requests).toHaveLength(0);
  });
});

describe("agents_list called with a switch as text", () => {
  const cfg = {
    agents: { defaults: { subagents: { allowAgents: ["*"] } }, list: [{ id: "main", default: true }, { id: "wanda" }] },
  } as PlayerOneConfig;
  const record = (agentId: string) =>
    ({ agentId, entry: { id: agentId }, profile: null, name: agentId, sandbox: false, brief: "" }) as never;
  const tool = createAgentsListTool(
    { agentSessionKey: "agent:main:main" },
    {
      loadConfig: () => cfg,
      loadAgentRegistry: () => new Map<string, AgentRegistryRecord>([["wanda", record("wanda")]]),
      getSessionProjectId: () => "project-a",
      projectMembershipSet: () => new Set(["main", "wanda"]),
    },
  );

  it.each(["true", "TRUE"])("returns the full record for detail %j", async (detail) => {
    const result = await runOneToolCall(tool, { agentId: "wanda", detail });

    expect(result.isError).toBe(false);
    const payload = JSON.parse(toolResultText(result)) as { agents: Array<{ id: string; detail?: unknown }> };
    expect(payload.agents.map((agent) => agent.id)).toEqual(["wanda"]);
    expect(payload.agents[0]?.detail).toBeDefined();
  });
});

describe("exec called with its timeout and a switch as text", () => {
  it("gives its body the number and the switch", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const exec = createExecTool({ host: "gateway", security: "full", ask: "off" });
    const tool = {
      ...exec,
      execute: async (_id: string, params: unknown) => {
        calls.push(params as Record<string, unknown>);
        return jsonResult({ status: "completed" });
      },
    } as unknown as AgentTool;

    const result = await runOneToolCall(tool, { command: "ls", timeout: "30", background: "false", pty: "False" });

    expect(result.isError).toBe(false);
    expect(calls).toEqual([expect.objectContaining({ command: "ls", timeout: 30, background: false, pty: false })]);
  });
});
