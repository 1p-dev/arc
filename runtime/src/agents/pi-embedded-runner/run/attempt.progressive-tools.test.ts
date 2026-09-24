import { describe, expect, it, vi } from "vitest";
import {
  buildLoadableToolNameSet,
  rewriteUnloadedToolCallRecordToToolsLoad,
  rewriteUnloadedToolCallsToToolsLoad,
  wrapStreamFnAutoLoadUnloadedToolCalls,
} from "./attempt.progressive-tools.js";

describe("progressive tool auto-load rewrite", () => {
  it("rewrites loadable but currently unloaded tool calls to tools_load, carrying the call", () => {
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
    const rewritten = { tools: ["web_search"], call: { query: "malta" } };
    expect(message.content[1]).toEqual({
      type: "toolUse",
      id: "toolu_1",
      name: "tools_load",
      input: rewritten,
      args: rewritten,
      arguments: rewritten,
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
    // Only the field pi reads is written on a pi-shaped call, so a large call
    // is not stored three times over.
    expect(toolCall).toEqual({
      id: "toolu_1",
      name: "tools_load",
      arguments: { tools: ["web_search"], call: { query: "Malta" } },
    });
  });

  it("keeps repairing arguments for a previously rewritten streaming tool-call id", () => {
    const autoLoadByToolCallId = new Map<string, { name: string; args: unknown }>();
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
      arguments: { tools: ["web_search"], call: { query: "Malta" } },
    });
  });

  it("refreshes the carried call from a completed sighting and never replaces it with the synthetic load", () => {
    const params = {
      allowedToolNames: new Set(["tools_load"]),
      loadableToolNames: new Set(["web_search"]),
      autoLoadByToolCallId: new Map<string, { name: string; args: unknown }>(),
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
    // A later copy of the synthetic load, without its call, gets the
    // remembered call back rather than erasing it.
    const syntheticCopy = {
      type: "toolCall",
      id: "toolu_1",
      name: "tools_load",
      arguments: { tools: ["web_search"] } as Record<string, unknown>,
    };
    rewriteUnloadedToolCallRecordToToolsLoad(syntheticCopy, params);
    expect(syntheticCopy.arguments).toEqual({ tools: ["web_search"], call: { query: "Malta" } });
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
    const wrapped = wrapStreamFnAutoLoadUnloadedToolCalls((() => stream) as never, {
      allowedToolNames: new Set(["tools_load"]),
      loadableToolNames: new Set(["web_search"]),
    });
    const wrappedStream = await wrapped({} as never, {} as never, {} as never);
    const events: unknown[] = [];

    for await (const event of wrappedStream) {
      events.push(event);
      if (events.length === 1) {
        expect(partialCall.name).toBe("web_search");
        expect(partialCall.arguments).toEqual({});
      }
    }
    await wrappedStream.result();

    expect(completedCall.name).toBe("tools_load");
    expect(completedCall.arguments).toEqual({ tools: ["web_search"], call: { query: "Malta" } });
  });

  it("writes the same bytes, tools before call, however many times a call is seen", async () => {
    // The rewritten call is persisted and replayed on every later turn, so its
    // bytes must not move between the toolcall_end pass, the result() pass and
    // the next run's reload from disk, or the cached prefix breaks there.
    const completedCall = {
      type: "toolCall",
      id: "toolu_1",
      name: "write",
      arguments: { path: "a.md", content: "hello" },
    };
    const finalMessage = { role: "assistant", content: [completedCall] };
    const stream = {
      async result() {
        return finalMessage;
      },
      [Symbol.asyncIterator]() {
        return (async function* () {
          yield { type: "toolcall_end", toolCall: completedCall, partial: finalMessage, message: finalMessage };
        })();
      },
    };
    const wrapped = wrapStreamFnAutoLoadUnloadedToolCalls((() => stream) as never, {
      allowedToolNames: new Set(["tools_load"]),
      loadableToolNames: new Set(["write"]),
    });
    const wrappedStream = await wrapped({} as never, {} as never, {} as never);
    for await (const _event of wrappedStream) {
      // drain
    }
    const afterStream = JSON.stringify(finalMessage);
    await wrappedStream.result();

    expect(JSON.stringify(finalMessage)).toBe(afterStream);
    expect(afterStream).toBe(
      JSON.stringify({
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "toolu_1",
            name: "tools_load",
            arguments: { tools: ["write"], call: { path: "a.md", content: "hello" } },
          },
        ],
      }),
    );
    expect(JSON.stringify(JSON.parse(afterStream))).toBe(afterStream);
  });

  it("carries no call when the model's arguments are not an object", () => {
    const toolCall = { type: "toolCall", id: "toolu_1", name: "web_search", arguments: "not json" };

    rewriteUnloadedToolCallRecordToToolsLoad(toolCall, {
      allowedToolNames: new Set(["tools_load"]),
      loadableToolNames: new Set(["web_search"]),
    });

    expect(toolCall.arguments).toEqual({ tools: ["web_search"] });
  });

  it("leaves a tools_load the model wrote itself alone, call and all", () => {
    const own = {
      role: "assistant",
      content: [
        { type: "toolCall", id: "toolu_1", name: "tools_load", arguments: { tools: ["write"], call: { path: "a" } } },
      ],
    };
    const before = JSON.stringify(own);

    expect(
      rewriteUnloadedToolCallsToToolsLoad(own, {
        allowedToolNames: new Set(["tools_load"]),
        loadableToolNames: new Set(["write"]),
      }),
    ).toBe(false);
    expect(JSON.stringify(own)).toBe(before);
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
