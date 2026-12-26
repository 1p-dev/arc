import { describe, expect, it, vi } from "vitest";
import { outputWithoutHiddenTodos } from "./hidden-todo-output.js";
import { handleToolExecutionEnd, handleToolExecutionStart } from "./pi-embedded-subscribe.handlers.tools.js";
import type { EmbeddedPiSubscribeContext } from "./pi-embedded-subscribe.handlers.types.js";
import { jsonResult } from "./tools/common.js";

const ITEMS = [{ id: "a", text: "Compare prices", status: "pending" }];
const HIDDEN = { status: "ok", action: "edit", hiddenList: { list: "Stall checks", revision: 1, items: ITEMS } };
const SHOWN = { status: "ok", action: "edit", list: "Market stall", revision: 1, items: ITEMS };
const index = (list: string, hidden: boolean) => ({ list, hidden, open: 1, revision: 1 });

function shown(payload: unknown, args: unknown = { action: "view" }, toolName = "todo") {
  const result = jsonResult(payload);
  const outputText = JSON.stringify(payload, null, 2);
  return { outputText, out: outputWithoutHiddenTodos({ toolName, args, result, outputText }) };
}

describe("a hidden TODO list in full verbose output", () => {
  it("is left out: made, viewed, or answered with by a refused edit", () => {
    expect(shown(HIDDEN).out).toBeUndefined();
    expect(shown({ status: "error", error: "revision_conflict", current: HIDDEN }).out).toBeUndefined();
  });

  it("is left out when tools_load carried the call", () => {
    const args = { tools: ["todo"], call: { action: "edit", list: "Stall checks", hidden: true } };
    expect(shown(HIDDEN, args, "tools_load").out).toBeUndefined();
  });

  it("loses its name from the index, which keeps the shown ones", () => {
    const view = { status: "ok", action: "view", items: [] };
    const mixed = shown({ ...view, lists: [index("Market stall", false), index("Stall checks", true)] }).out;
    expect(JSON.parse(mixed ?? "")).toEqual({ ...view, lists: [index("Market stall", false)] });
    expect(JSON.parse(shown({ ...view, lists: [index("Stall checks", true)] }).out ?? "")).toEqual(view);
  });

  it("leaves a result it cannot read out when the call named a list", () => {
    const result = { content: [{ type: "text", text: "cut short" }] };
    const outputText = "cut short";
    const read = (args: unknown) => outputWithoutHiddenTodos({ toolName: "todo", args, result, outputText });
    expect(read({ action: "view", list: "Stall checks" })).toBeUndefined();
    expect(read({ action: "view" })).toBe("cut short");
  });

  it("changes nothing else: the unnamed list, a shown one, another tool", () => {
    for (const payload of [{ status: "ok", action: "view", items: ITEMS, markdown: "[-] a" }, SHOWN]) {
      const { out, outputText } = shown(payload);
      expect(out).toBe(outputText);
    }
    const other = shown(HIDDEN, {}, "exec");
    expect(other.out).toBe(other.outputText);
  });
});

describe("the tool handlers send full verbose output through it", () => {
  function verboseContext() {
    const emitToolOutput = vi.fn();
    const ctx = {
      params: { runId: "hidden-todo-run", onToolResult: vi.fn(), onAgentEvent: vi.fn() },
      state: {
        toolMetaById: new Map(),
        toolMetas: [],
        toolSummaryById: new Set(),
        pendingMessagingTexts: new Map(),
        pendingMessagingTargets: new Map(),
        pendingMessagingMediaUrls: new Map(),
        pendingToolMediaUrls: [],
        messagingToolSentTexts: [],
        messagingToolSentTextsNormalized: [],
        messagingToolSentMediaUrls: [],
        messagingToolSentTargets: [],
      },
      log: { debug: vi.fn(), warn: vi.fn() },
      shouldEmitToolResult: () => true,
      shouldEmitToolOutput: () => true,
      emitToolSummary: vi.fn(),
      emitToolOutput,
      trimMessagingToolSent: vi.fn(),
      flushBlockReplyBuffer: vi.fn(),
    } as unknown as EmbeddedPiSubscribeContext;
    return { ctx, emitToolOutput };
  }

  async function run(ctx: EmbeddedPiSubscribeContext, id: string, args: Record<string, unknown>, payload: unknown) {
    await handleToolExecutionStart(ctx, { type: "tool_execution_start", toolName: "todo", toolCallId: id, args });
    await handleToolExecutionEnd(ctx, {
      type: "tool_execution_end",
      toolName: "todo",
      toolCallId: id,
      isError: false,
      result: jsonResult(payload),
    });
  }

  it("sends a shown list and not a hidden one, and never the hidden name on the summary line", async () => {
    const { ctx, emitToolOutput } = verboseContext();
    await run(ctx, "c1", { action: "edit", list: "Stall checks", hidden: true, items: ITEMS }, HIDDEN);
    expect(emitToolOutput).not.toHaveBeenCalled();
    await run(ctx, "c2", { action: "edit", list: "Market stall", items: ITEMS }, SHOWN);
    expect(emitToolOutput).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(vi.mocked(ctx.emitToolSummary).mock.calls)).not.toContain("Stall checks");
  });
});
