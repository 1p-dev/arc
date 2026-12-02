import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { calledToolNames } from "../json-rpc-body.js";
import type { McpSessionActor } from "../session-actor.js";
import { type McpSessionToolDefinition, McpToolError } from "../tool-definition.js";
import { buildSessionToolLoadingTools } from "./session-tool-loading.js";

/**
 * `tools_call` reaches a tool by another name, so two things that read a call by its tool's name read through it: a
 * fault inside the tool is logged once, by that tool's name and never its arguments, and the per-tool budgets count the
 * tool it calls (lane U's review).
 */

const warned = vi.hoisted(() => [] as string[]);

vi.mock("../../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (name: string) => {
      const real = actual.createSubsystemLogger(name);
      return Object.assign(Object.create(real) as typeof real, {
        warn: (line: string) => {
          warned.push(line);
        },
      });
    },
  };
});

const actor: McpSessionActor = {
  logId: "credential=hs_test",
  sessionKey: "agent:claude:acp:test",
  agentId: "claude",
  speakerKey: "agent:claude:acp:test",
  requireStanding: () => "agent:claude:acp:test",
  turn: () => ({ origin: { passedOn: true } }) as ReturnType<McpSessionActor["turn"]>,
};

const breaks: McpSessionToolDefinition = {
  name: "breaks",
  description: "A tool that fails.",
  inputSchema: { note: z.string().optional() },
  run: async () => {
    throw new Error("the disk went away");
  },
};

const refuses: McpSessionToolDefinition = {
  name: "refuses",
  description: "A tool that refuses.",
  inputSchema: {},
  run: async () => {
    throw new McpToolError("invalid_argument", "No.");
  },
};

function callTool(): McpSessionToolDefinition {
  const tools = buildSessionToolLoadingTools({
    actor,
    universe: [breaks, refuses],
    onListChanged: () => {},
    deps: { forceLoaded: async () => [], loaded: () => [], load: async () => ({ added: [], alreadyPresent: [] }) },
  });
  const found = tools.find((tool) => tool.name === "tools_call");
  if (!found) {
    throw new Error("no tools_call");
  }
  return found;
}

describe("a fault inside a tool called through tools_call", () => {
  it("is logged once by the tool that failed, never its arguments, and answered as that tool's", async () => {
    warned.length = 0;
    const error = await callTool()
      .run({ actor }, { name: "breaks", arguments: { note: "private words" } })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(McpToolError);
    expect((error as McpToolError).code).toBe("unavailable");
    expect((error as McpToolError).message).toContain("breaks failed");
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain("evt=mcp_tool_failed tool=breaks via=tools_call credential=hs_test");
    expect(warned[0]).not.toContain("private words");
  });

  it("passes a tool's own refusal on as it is, and logs nothing", async () => {
    warned.length = 0;
    const error = await callTool()
      .run({ actor }, { name: "refuses", arguments: {} })
      .catch((caught: unknown) => caught);

    expect((error as McpToolError).message).toBe("No.");
    expect(warned).toEqual([]);
  });
});

describe("the tools a request calls", () => {
  const call = (params: unknown) => ({ jsonrpc: "2.0", id: 1, method: "tools/call", params });

  it("are a direct call's tool, and both tools_call and the tool it calls through", () => {
    expect(calledToolNames(call({ name: "teammate", arguments: {} }))).toEqual(["teammate"]);
    expect(calledToolNames(call({ name: "tools_call", arguments: { name: "teammate", arguments: {} } }))).toEqual([
      "tools_call",
      "teammate",
    ]);
    expect(
      calledToolNames(call({ name: "tools_call", arguments: { name: "mcp__player-one__teammate", arguments: {} } })),
    ).toEqual(["tools_call", "teammate"]);
    expect(
      calledToolNames(call({ name: "tools_call", arguments: { name: "mcp_player-one_journal", arguments: {} } })),
    ).toEqual(["tools_call", "journal"]);
  });

  it("are tools_call alone when what it names is not a name", () => {
    expect(calledToolNames(call({ name: "tools_call", arguments: { name: ["teammate"] } }))).toEqual(["tools_call"]);
    expect(calledToolNames(call({ name: "tools_call", arguments: "teammate" }))).toEqual(["tools_call"]);
  });
});
