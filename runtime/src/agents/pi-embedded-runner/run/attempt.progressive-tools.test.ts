import { describe, expect, it, vi } from "vitest";
import {
  buildLoadableToolNameSet,
  rewriteUnloadedToolCallRecordToToolsLoad,
  rewriteUnloadedToolCallsToToolsLoad,
  wrapStreamFnAutoLoadUnloadedToolCalls,
} from "./attempt.progressive-tools.js";

describe("progressive tool auto-load rewrite", () => {
  it("rewrites loadable but currently unloaded tool calls to tools_load", () => {
    const message = {
      role: "assistant",
      content: [
        { type: "text", text: "Searching now." },
        {
          type: "toolUse",
          id: "toolu_1",
          name: "web_search",
          input: { query: "malta" },
          args: { query: "malta" },
        },
      ],
    };
    const onRewrite = vi.fn();

    const changed = rewriteUnloadedToolCallsToToolsLoad(message, {
      allowedToolNames: new Set(["tools_load", "exec"]),
      loadableToolNames: new Set(["web_search"]),
      onRewrite,
    });

    expect(changed).toBe(true);
    expect(message.content[1]).toEqual({
      type: "toolUse",
      id: "toolu_1",
      name: "tools_load",
      input: { tools: ["web_search"] },
      args: { tools: ["web_search"] },
      arguments: { tools: ["web_search"] },
    });
    expect(onRewrite).toHaveBeenCalledWith("web_search");
  });

  it("rewrites completed tool-call event records before execution", () => {
    const toolCall = {
      id: "toolu_1",
      name: "web_search",
      arguments: { query: "Malta" },
    };

    const changed = rewriteUnloadedToolCallRecordToToolsLoad(toolCall, {
      allowedToolNames: new Set(["tools_load", "exec"]),
      loadableToolNames: new Set(["web_search"]),
    });

    expect(changed).toBe(true);
    expect(toolCall).toEqual({
      id: "toolu_1",
      name: "tools_load",
      arguments: { tools: ["web_search"] },
      input: { tools: ["web_search"] },
      args: { tools: ["web_search"] },
    });
  });

  it("keeps repairing arguments for a previously rewritten streaming tool-call id", () => {
    const autoLoadByToolCallId = new Map<string, string>();
    const params = {
      allowedToolNames: new Set(["tools_load", "exec"]),
      loadableToolNames: new Set(["web_search"]),
      autoLoadByToolCallId,
    };

    const partialBlock = {
      type: "toolCall",
      id: "toolu_1",
      name: "web_search",
      arguments: {},
    };
    expect(rewriteUnloadedToolCallRecordToToolsLoad(partialBlock, params)).toBe(true);

    const completedBlock = {
      type: "toolCall",
      id: "toolu_1",
      name: "tools_load",
      arguments: { query: "Malta" },
    };
    expect(rewriteUnloadedToolCallRecordToToolsLoad(completedBlock, params)).toBe(true);
    expect(completedBlock).toEqual({
      type: "toolCall",
      id: "toolu_1",
      name: "tools_load",
      arguments: { tools: ["web_search"] },
      input: { tools: ["web_search"] },
      args: { tools: ["web_search"] },
    });
  });

  it("refreshes replay arguments from a completed call without storing the synthetic load request", () => {
    const autoLoadByToolCallId = new Map<string, string>();
    const autoLoadPending = new Map<string, { name: string; args: unknown }>();
    const params = {
      allowedToolNames: new Set(["tools_load"]),
      loadableToolNames: new Set(["web_search"]),
      autoLoadByToolCallId,
      autoLoadPending,
    };

    expect(
      rewriteUnloadedToolCallRecordToToolsLoad(
        {
          type: "toolCall",
          id: "toolu_1",
          name: "web_search",
          arguments: {},
        },
        params,
      ),
    ).toBe(true);
    expect(
      rewriteUnloadedToolCallRecordToToolsLoad(
        {
          type: "toolCall",
          id: "toolu_1",
          name: "tools_load",
          arguments: { query: "Malta" },
        },
        params,
      ),
    ).toBe(true);
    expect(autoLoadPending.get("toolu_1")).toEqual({
      name: "web_search",
      args: { query: "Malta" },
    });

    rewriteUnloadedToolCallRecordToToolsLoad(
      {
        type: "toolCall",
        id: "toolu_1",
        name: "tools_load",
        arguments: { tools: ["web_search"] },
      },
      params,
    );
    expect(autoLoadPending.get("toolu_1")?.args).toEqual({ query: "Malta" });
  });

  it("waits for toolcall_end before capturing arguments from a streamed call", async () => {
    const partialCall = {
      type: "toolCall",
      id: "toolu_1",
      name: "web_search",
      arguments: {},
    };
    const completedCall = {
      type: "toolCall",
      id: "toolu_1",
      name: "web_search",
      arguments: { query: "Malta" },
    };
    const finalMessage = { role: "assistant", content: [completedCall] };
    const stream = {
      async result() {
        return finalMessage;
      },
      [Symbol.asyncIterator]() {
        return (async function* () {
          yield {
            type: "toolcall_delta",
            partial: { role: "assistant", content: [partialCall] },
          };
          yield {
            type: "toolcall_end",
            toolCall: completedCall,
            message: finalMessage,
          };
        })();
      },
    };
    const autoLoadPending = new Map<string, { name: string; args: unknown }>();
    const wrapped = wrapStreamFnAutoLoadUnloadedToolCalls((() => stream) as never, {
      allowedToolNames: new Set(["tools_load"]),
      loadableToolNames: new Set(["web_search"]),
      autoLoadPending,
    });
    const wrappedStream = await wrapped({} as never, {} as never, {} as never);
    const events: unknown[] = [];

    for await (const event of wrappedStream) {
      events.push(event);
      if (events.length === 1) {
        expect(partialCall.name).toBe("web_search");
        expect(autoLoadPending.size).toBe(0);
      }
    }
    await wrappedStream.result();

    expect(completedCall.name).toBe("tools_load");
    expect(completedCall.arguments).toEqual({ tools: ["web_search"] });
    expect(autoLoadPending.get("toolu_1")).toEqual({
      name: "web_search",
      args: { query: "Malta" },
    });
  });

  it("leaves unknown or already allowed tool calls unchanged", () => {
    const allowed = {
      role: "assistant",
      content: [{ type: "toolUse", id: "toolu_1", name: "exec", input: { command: "pwd" } }],
    };
    const unknown = {
      role: "assistant",
      content: [{ type: "toolUse", id: "toolu_2", name: "missing_tool", input: {} }],
    };
    const params = {
      allowedToolNames: new Set(["tools_load", "exec"]),
      loadableToolNames: new Set(["web_search"]),
    };

    expect(rewriteUnloadedToolCallsToToolsLoad(allowed, params)).toBe(false);
    expect(rewriteUnloadedToolCallsToToolsLoad(unknown, params)).toBe(false);
    expect(allowed.content[0].name).toBe("exec");
    expect(unknown.content[0].name).toBe("missing_tool");
  });

  it("computes loadable names from the outer policy minus the current tool schema", () => {
    expect(
      Array.from(
        buildLoadableToolNameSet({
          allToolNames: ["tools_load", "exec", "web_search", "web_fetch"],
          allowedToolNames: new Set(["tools_load", "exec"]),
        }),
      ).toSorted(),
    ).toEqual(["web_fetch", "web_search"]);
  });
});
