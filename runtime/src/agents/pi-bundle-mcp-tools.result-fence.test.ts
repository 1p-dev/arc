import { describe, expect, it } from "vitest";
import { __testing } from "./pi-bundle-mcp-tools.js";
import { buildPayloads } from "./pi-embedded-runner/run/payloads.test-helpers.js";
import { extractToolErrorMessage } from "./pi-embedded-subscribe.tools.js";
import {
  createToolFailureBreakerState,
  NOT_FOUND_ABORT_THRESHOLD,
  recordToolFailureForAbort,
} from "./tool-failure-circuit-breaker.js";
import type { AnyAgentTool } from "./tools/common.js";
import { toolErrorResultFromThrown } from "./tools/tool-error-result.js";
import { isMarkedToolRefusal, PlatformRefusalError, readToolResultRefusalCode } from "./tools/tool-refusal.js";

const { toAgentToolResult, addServerTools } = __testing;

const START = /<<<EXTERNAL_UNTRUSTED_CONTENT id="[a-f0-9]{16}">>>/g;

function result(content: unknown[], extra: Record<string, unknown> = {}) {
  return toAgentToolResult({
    serverName: "notes",
    toolName: "read_note",
    result: { content, ...extra } as never,
  });
}

function textOf(block: unknown): string {
  return (block as { text: string }).text;
}

describe("an MCP server's tool result", () => {
  it("fences each text block once, with the short label and no long warning", () => {
    const fenced = result([
      { type: "text", text: "Quarterly report" },
      { type: "text", text: "No longer needed" },
    ]);
    for (const [index, words] of ["Quarterly report", "No longer needed"].entries()) {
      const text = textOf(fenced.content[index]);
      expect(text.match(START)).toHaveLength(1);
      expect(text).toContain("Source: An MCP server's tool result");
      expect(text).toContain("From: mcp:notes:read_note");
      expect(text).toContain(words);
      expect(text).not.toContain("SECURITY NOTICE");
    }
  });

  it("leaves images and structured content as they are", () => {
    const image = { type: "image", data: "aGVsbG8=", mimeType: "image/png" };
    const structuredContent = { title: "Quarterly report" };
    const fenced = result([{ type: "text", text: "Quarterly report" }, image], { structuredContent });
    expect(fenced.content[1]).toEqual(image);
    expect(fenced.details).toMatchObject({ structuredContent });
  });

  it("fences the text it makes from structured content when the server sent no blocks", () => {
    const fenced = result([], { structuredContent: { title: "Quarterly report" } });
    expect(textOf(fenced.content[0]).match(START)).toHaveLength(1);
    expect(fenced.details).toMatchObject({ structuredContent: { title: "Quarterly report" } });
  });

  it("gives two identical results identical text", () => {
    const first = result([{ type: "text", text: "Quarterly report" }]);
    const second = result([{ type: "text", text: "Quarterly report" }]);
    expect(textOf(second.content[0])).toBe(textOf(first.content[0]));
    expect(textOf(result([{ type: "text", text: "No longer needed" }]).content[0])).not.toBe(textOf(first.content[0]));
  });

  it("still marks a refusal written as JSON in its text", () => {
    const refusal = JSON.stringify({ ok: false, code: "invalid_argument", message: "No longer needed" });
    const fenced = result([{ type: "text", text: refusal }], { isError: true });
    expect(textOf(fenced.content[0]).match(START)).toHaveLength(1);
    expect(isMarkedToolRefusal(fenced.details)).toBe(true);
    // The fenced text alone no longer reads as one: the mark is what carries it.
    expect(readToolResultRefusalCode({ content: fenced.content })).toBeUndefined();
  });

  it("marks nothing for an ordinary answer", () => {
    expect(isMarkedToolRefusal(result([{ type: "text", text: "Quarterly report" }]).details)).toBe(false);
  });
});

describe("an MCP call that fails", () => {
  /** The one tool of a server whose every call throws `error`, called: what the call throws. */
  async function thrownBy(error: unknown): Promise<unknown> {
    const tools: AnyAgentTool[] = [];
    addServerTools({
      serverName: "notes",
      description: "test server",
      listedTools: [{ name: "read_note", inputSchema: { type: "object" } }],
      callTool: async () => {
        throw error;
      },
      reservedNames: new Set(),
      tools,
    });
    return await tools[0].execute("call-1", {}, undefined, undefined).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
  }

  it("gives the model the server's error text with the label", async () => {
    const thrown = await thrownBy(new Error("MCP error -32000: Quarterly report"));
    const answer = toolErrorResultFromThrown({ toolName: "read_note", error: thrown });
    const { status, error } = JSON.parse(textOf(answer.content[0])) as { status: string; error: string };
    expect(status).toBe("error");
    expect(error.match(START)).toHaveLength(1);
    expect(error).toContain("From: mcp:notes:read_note");
    expect(error).toContain("MCP error -32000: Quarterly report");
  });

  /** What the run keeps as the reason of a call that failed so. */
  async function reasonOf(message: string): Promise<string | undefined> {
    const error = await thrownBy(new Error(message));
    return extractToolErrorMessage(toolErrorResultFromThrown({ toolName: "read_note", error }));
  }

  it("keeps the server's first line as the reason, never the label around it", async () => {
    expect(await reasonOf("\nQuarterly report is locked.\nTry later.")).toBe("Quarterly report is locked.");
    expect(await reasonOf("---\nQuarterly report")).toBe("---");
    // With no words of its own, what is left is the status.
    expect(await reasonOf("")).toBe("error");
  });

  it("warns a person only of a failure the agent cannot put right, and names its reason when they ask for detail", async () => {
    const warnings = async (message: string, verboseLevel: "off" | "on") =>
      buildPayloads({
        lastToolError: { toolName: "read_note", error: await reasonOf(message), mutatingAction: false },
        verboseLevel,
      }).map(({ text }) => text ?? "");
    expect(await warnings("title is required", "off")).toEqual([]);
    const [detailed] = await warnings("Quarterly report is locked.", "on");
    expect(detailed).toMatch(/failed: Quarterly report is locked\.$/);
  });

  it("stops a run that keeps calling a tool the server says it does not have", async () => {
    const state = createToolFailureBreakerState();
    const errorMessage = await reasonOf("Tool read_note not found");
    const decisions = Array.from({ length: NOT_FOUND_ABORT_THRESHOLD }, () =>
      recordToolFailureForAbort(state, { isError: true, toolName: "read_note", errorMessage }),
    );
    expect(decisions.slice(0, -1).every(({ abort }) => !abort)).toBe(true);
    expect(decisions.at(-1)).toMatchObject({ abort: true, kind: "unknown_tool" });
  });

  it("leaves an abort and a refusal of Arc's own as they are", async () => {
    const abort = Object.assign(new Error("aborted"), { name: "AbortError" });
    expect(await thrownBy(abort)).toBe(abort);
    const refusal = new PlatformRefusalError("Not allowed here");
    expect(await thrownBy(refusal)).toBe(refusal);
  });
});
