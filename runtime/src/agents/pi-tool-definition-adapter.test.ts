import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "@sinclair/typebox";
import { describe, expect, it } from "vitest";
import { toToolDefinitions } from "./pi-tool-definition-adapter.js";

type ToolExecute = ReturnType<typeof toToolDefinitions>[number]["execute"];
const extensionContext = {} as Parameters<ToolExecute>[4];

async function executeThrowingTool(name: string, callId: string) {
  const tool = {
    name,
    label: name === "bash" ? "Bash" : "Boom",
    description: "throws",
    parameters: Type.Object({}),
    execute: async () => {
      throw new Error("nope");
    },
  } satisfies AgentTool;

  const defs = toToolDefinitions([tool]);
  const def = defs[0];
  if (!def) {
    throw new Error("missing tool definition");
  }
  return await def.execute(callId, {}, undefined, undefined, extensionContext);
}

async function executeTool(tool: AgentTool, callId: string) {
  const defs = toToolDefinitions([tool]);
  const def = defs[0];
  if (!def) {
    throw new Error("missing tool definition");
  }
  return await def.execute(callId, {}, undefined, undefined, extensionContext);
}

describe("pi tool definition adapter", () => {
  it("preserves pre-validation argument preparation", () => {
    const prepareArguments = (args: unknown) => ({
      canonical: (args as { legacy?: string }).legacy ?? "",
    });
    const tool = {
      name: "prepared_tool",
      label: "Prepared Tool",
      description: "normalizes legacy arguments",
      parameters: Type.Object({ canonical: Type.String() }),
      prepareArguments,
      execute: async () => ({
        content: [{ type: "text" as const, text: "ok" }],
        details: {},
      }),
    } satisfies AgentTool;

    const [definition] = toToolDefinitions([tool]);
    // Composed with the argument check (`tools/tool-arguments.ts`), which reads
    // what the tool's own preparation made of the call: `legacy` is not a
    // parameter of this tool, and the prepared call is not refused for it.
    expect(definition?.prepareArguments?.({ legacy: "value" })).toEqual({
      canonical: "value",
    });
  });

  it("runs a message that changes a file in order, and leaves other tools side by side", () => {
    const tool = (name: string, executionMode?: "parallel") =>
      ({
        name,
        label: name,
        description: name,
        parameters: Type.Object({}),
        ...(executionMode ? { executionMode } : {}),
        execute: async () => ({ content: [], details: {} }),
      }) satisfies AgentTool;
    const modes = (tools: AgentTool[]) => toToolDefinitions(tools).map((definition) => definition.executionMode);

    expect(modes([tool("write"), tool("edit"), tool("apply_patch")])).toEqual([
      "sequential",
      "sequential",
      "sequential",
    ]);
    expect(modes([tool("read"), tool("exec")])).toEqual([undefined, undefined]);
    expect(modes([tool("write", "parallel")])).toEqual(["parallel"]);
  });

  it("wraps tool errors into a tool result", async () => {
    const result = await executeThrowingTool("boom", "call1");

    expect(result.details).toMatchObject({
      status: "error",
      tool: "boom",
    });
    expect(result.details).toMatchObject({ error: "nope" });
    expect(JSON.stringify(result.details)).not.toContain("\n    at ");
  });

  it("normalizes exec tool aliases in error results", async () => {
    const result = await executeThrowingTool("bash", "call2");

    expect(result.details).toMatchObject({
      status: "error",
      tool: "exec",
      error: "nope",
    });
  });

  it("coerces details-only tool results to include content", async () => {
    const tool = {
      name: "memory_query",
      label: "Memory Query",
      description: "returns details only",
      parameters: Type.Object({}),
      execute: (async () => ({
        details: {
          hits: [{ id: "a1", score: 0.9 }],
        },
      })) as unknown as AgentTool["execute"],
    } satisfies AgentTool;

    const result = await executeTool(tool, "call3");
    expect(result.details).toEqual({
      hits: [{ id: "a1", score: 0.9 }],
    });
    expect(result.content[0]).toMatchObject({ type: "text" });
    expect((result.content[0] as { text?: string }).text).toContain('"hits"');
  });

  it("coerces non-standard object results to include content", async () => {
    const tool = {
      name: "memory_query_raw",
      label: "Memory Query Raw",
      description: "returns plain object",
      parameters: Type.Object({}),
      execute: (async () => ({
        count: 2,
        ids: ["m1", "m2"],
      })) as unknown as AgentTool["execute"],
    } satisfies AgentTool;

    const result = await executeTool(tool, "call4");
    expect(result.details).toEqual({
      count: 2,
      ids: ["m1", "m2"],
    });
    expect(result.content[0]).toMatchObject({ type: "text" });
    expect((result.content[0] as { text?: string }).text).toContain('"count"');
  });
});
