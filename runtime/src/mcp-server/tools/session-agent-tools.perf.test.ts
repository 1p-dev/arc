import { Type } from "@sinclair/typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AnyAgentTool } from "../../agents/tools/common.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { AgentToolDoorInput } from "../../gateway/agent-tool-door.js";
import { takeBusiestLoopHolderSinceLastRead } from "../../infra/loop-holders.js";
import type { McpSessionActor } from "../session-actor.js";
import { zodShapeConversionCountForTest, zodShapeOf } from "./agent-tool-shape.js";
import { buildSessionAgentTools, type SessionAgentToolDeps } from "./session-agent-tools.js";

const HARNESS_A = "agent:claude:acp:11111111-1111-4111-8111-111111111111";
const HARNESS_B = "agent:codex:acp:22222222-2222-4222-8222-222222222222";
const cfg = {
  agents: {
    list: [
      { id: "claude", tools: { allow: ["*"] } },
      { id: "codex", tools: { allow: ["workspace_read_file"] } },
    ],
  },
} as unknown as PlayerOneConfig;

const RESERVED = new Set(["manager_respond", "journal", "lock", "tools_search", "tools_load", "tools_call"]);

function makeTool(name: string, extra: Partial<AnyAgentTool> = {}): AnyAgentTool {
  return {
    name,
    label: name,
    description: `the ${name} tool`,
    parameters: {
      type: "object",
      properties: { path: { type: "string" }, query: { type: "string" } },
      required: ["path"],
    },
    execute: async () => ({ content: [{ type: "text", text: `${name} ran` }], details: { status: "ok" } }),
    ...extra,
  } as AnyAgentTool;
}

function betweenTurnsActor(sessionKey: string, agentId: string): McpSessionActor {
  return {
    logId: "credential=hs_test",
    sessionKey,
    starterSessionKey: "agent:main:main",
    agentId,
    speakerKey: sessionKey,
    requireStanding: () => `lc-${agentId}`,
    turn: () => ({ origin: { passedOn: true } }),
    reportTurn: () => ({ origin: { origin: "operator", passedOn: false } }),
  };
}

function depsFor(tools: AnyAgentTool[], overrides: Partial<SessionAgentToolDeps> = {}) {
  const doors: AgentToolDoorInput[] = [];
  const deps: SessionAgentToolDeps = {
    loadConfig: () => cfg,
    openDoor: (input) => {
      doors.push(input);
      return { ok: true, agentId: input.sessionKey === HARNESS_B ? "codex" : "claude", tools };
    },
    invoke: async (call) => ({ ok: true, result: await call.tool.execute(call.toolCallId, call.args) }),
    sandboxed: () => false,
    chainOf: () => undefined,
    halted: () => false,
    vaultTool: () => null,
    harnessOf: () => ({ readOnly: false }),
    secretValues: async () => [],
    ...overrides,
  };
  return { deps, doors };
}

afterEach(() => {
  vi.restoreAllMocks();
  takeBusiestLoopHolderSinceLastRead();
});

describe("Step 2 MCP zodShapeOf cache and single-tool dispatch", () => {
  it("caches zodShapeOf per schema object and structurally identical JSON without exposing mutable cache state", () => {
    const before = zodShapeConversionCountForTest();
    const staticSchema = Type.Object({
      query_cache_test: Type.String(),
      limit_cache_test: Type.Optional(Type.Number()),
    });

    const first = zodShapeOf(staticSchema);
    const second = zodShapeOf(staticSchema);
    const structurallyEqual = zodShapeOf(
      Type.Object({
        query_cache_test: Type.String(),
        limit_cache_test: Type.Optional(Type.Number()),
      }),
    );

    expect(Object.keys(first).toSorted()).toEqual(["limit_cache_test", "query_cache_test"]);
    expect(Object.keys(second).toSorted()).toEqual(["limit_cache_test", "query_cache_test"]);
    expect(Object.keys(structurallyEqual).toSorted()).toEqual(["limit_cache_test", "query_cache_test"]);
    // Only one conversion across the static hit and structurally equal rebuild.
    expect(zodShapeConversionCountForTest() - before).toBe(1);

    // Mutating a returned shape object must not poison subsequent reads.
    delete (first as Record<string, unknown>).query_cache_test;
    expect(Object.keys(zodShapeOf(staticSchema)).toSorted()).toEqual(["limit_cache_test", "query_cache_test"]);
  });

  it("opens the door once and skips sendDoorFor and unrelated zod conversions on a single non-messaging tool call", () => {
    const unrelatedTools = Array.from({ length: 40 }, (_, i) =>
      makeTool(`unrelated_tool_${i}`, {
        parameters: {
          type: "object",
          properties: { [`unique_unrelated_field_${i}`]: { type: "string" } },
        },
      }),
    );
    const target = makeTool("workspace_read_file", {
      parameters: {
        type: "object",
        properties: { unique_target_path_field: { type: "string" } },
        required: ["unique_target_path_field"],
      },
    });
    const messaging = makeTool("teammate_send");
    const { deps, doors } = depsFor([...unrelatedTools, target, messaging]);
    const conversionsBefore = zodShapeConversionCountForTest();

    const built = buildSessionAgentTools(betweenTurnsActor(HARNESS_A, "claude"), RESERVED, deps, {
      onlyToolNames: new Set(["workspace_read_file"]),
      includeSendDoor: false,
    });

    expect(built.map((tool) => tool.name)).toEqual(["workspace_read_file"]);
    // Must open the door once (with toolName set), never a second time for sendDoorFor.
    expect(doors).toHaveLength(1);
    expect(doors[0]?.toolName).toBe("workspace_read_file");
    // Only the single called tool's schema was converted (never the 40 unrelated tools).
    expect(zodShapeConversionCountForTest() - conversionsBefore).toBe(1);
  });

  it("opens only the report-turn door once for a between-turns messaging tool call", () => {
    const { deps, doors } = depsFor([makeTool("workspace_read_file"), makeTool("teammate_send")]);
    const built = buildSessionAgentTools(betweenTurnsActor(HARNESS_A, "claude"), RESERVED, deps, {
      onlyToolNames: new Set(["teammate_send"]),
      includeSendDoor: true,
    });

    expect(built.map((tool) => tool.name)).toEqual(["teammate_send"]);
    expect(doors).toHaveLength(1);
    expect(doors[0]?.toolName).toBe("teammate_send");
    expect(doors[0]?.turn?.operatorDeviceTurn?.origin).toEqual({ origin: "operator", passedOn: false });
  });

  it("refuses denied, reserved, read-only-blocked, and cross-agent disallowed tools without leaking across agents", () => {
    const { deps: readOnlyDeps, doors: readOnlyDoors } = depsFor([makeTool("workspace_write_file")], {
      harnessOf: () => ({ readOnly: true }),
    });
    expect(
      buildSessionAgentTools(betweenTurnsActor(HARNESS_A, "claude"), RESERVED, readOnlyDeps, {
        onlyToolNames: new Set(["workspace_write_file"]),
        includeSendDoor: false,
      }),
    ).toEqual([]);
    expect(readOnlyDoors).toHaveLength(0);

    // Agent A gets workspace_write_file; Agent B's door refuses it -> Agent B gets nothing.
    const { deps: doorDeps } = depsFor([], {
      openDoor: (input) =>
        input.sessionKey === HARNESS_A
          ? { ok: true, agentId: "claude", tools: [makeTool("workspace_write_file")] }
          : { ok: true, agentId: "codex", tools: [makeTool("workspace_read_file")] },
    });
    const toolsA = buildSessionAgentTools(betweenTurnsActor(HARNESS_A, "claude"), RESERVED, doorDeps, {
      onlyToolNames: new Set(["workspace_write_file"]),
      includeSendDoor: false,
    });
    const toolsB = buildSessionAgentTools(betweenTurnsActor(HARNESS_B, "codex"), RESERVED, doorDeps, {
      onlyToolNames: new Set(["workspace_write_file"]),
      includeSendDoor: false,
    });
    expect(toolsA.map((t) => t.name)).toEqual(["workspace_write_file"]);
    expect(toolsB).toEqual([]);
  });

  it("records synchronous build time under mcp:build-session-tools", () => {
    const { deps } = depsFor([makeTool("workspace_read_file")]);
    takeBusiestLoopHolderSinceLastRead();

    let tick = 20_000;
    vi.spyOn(Date, "now").mockImplementation(() => {
      tick += 7;
      return tick;
    });

    buildSessionAgentTools(betweenTurnsActor(HARNESS_A, "claude"), RESERVED, deps, {
      onlyToolNames: new Set(["workspace_read_file"]),
      includeSendDoor: false,
    });
    const busiest = takeBusiestLoopHolderSinceLastRead();
    expect(busiest?.name).toBe("mcp:build-session-tools");
    expect(busiest?.holds).toBe(1);
    expect(busiest?.ms).toBeGreaterThanOrEqual(7);
  });
});
