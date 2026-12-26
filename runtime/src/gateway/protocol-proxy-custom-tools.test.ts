import type { ToolCall } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import {
  chatToolCall,
  customCallAsFunction,
  customToolChoiceAsFunction,
  customToolsAsFunctions,
} from "./protocol-proxy-custom-tools.js";

/** The shape GitHub Copilot CLI 1.0.114 sends for a GPT model on chat completions, its grammar cut short. */
const APPLY_PATCH = {
  type: "custom",
  custom: {
    name: "apply_patch",
    description: "Use the `apply_patch` tool to edit files.",
    format: { type: "grammar", grammar: { syntax: "lark", definition: "start: begin_patch hunk+ end_patch" } },
  },
};
const PATCH = '*** Begin Patch\n*** Add File: a.txt\n+say "hi"\n*** End Patch\n';

function call(args: Record<string, unknown>, name = "apply_patch"): ToolCall {
  return { type: "toolCall", id: "call_1", name, arguments: args };
}

describe("a custom tool on the translating chat route", () => {
  it("goes to the model as a function with one text field, its grammar in the description", () => {
    const view = { type: "function", function: { name: "view", parameters: {} } };
    const { tools, customNames } = customToolsAsFunctions([view, APPLY_PATCH]);

    expect([...customNames]).toEqual(["apply_patch"]);
    expect(tools).toEqual([
      view,
      {
        type: "function",
        function: {
          name: "apply_patch",
          description: expect.stringContaining("start: begin_patch hunk+ end_patch"),
          parameters: expect.objectContaining({ type: "object", required: ["input"] }),
        },
      },
    ]);
  });

  it("leaves tools that are not a list, and tools of any other type, for the route to judge", () => {
    expect(customToolsAsFunctions(undefined).tools).toBeUndefined();
    expect(customToolsAsFunctions("x").tools).toBe("x");
    const other = [{ type: "local_shell" }, null];
    expect(customToolsAsFunctions(other).tools).toEqual(other);
  });

  it("comes back as the custom call the caller declared, its text unchanged", () => {
    expect(chatToolCall(call({ input: PATCH }), new Set(["apply_patch"]))).toEqual({
      id: "call_1",
      type: "custom",
      custom: { name: "apply_patch", input: PATCH },
    });
  });

  it("hands arguments without the text back whole, for the caller's tool to refuse", () => {
    expect(chatToolCall(call({ patch: "x" }), new Set(["apply_patch"]))).toMatchObject({
      custom: { input: '{"patch":"x"}' },
    });
  });

  it("leaves a function tool's call a function call", () => {
    expect(chatToolCall(call({ input: "x" }, "view"), new Set(["apply_patch"]))).toEqual({
      id: "call_1",
      type: "function",
      function: { name: "view", arguments: '{"input":"x"}' },
    });
  });

  it("is read back from the history as the function call the model made", () => {
    const sent = { id: "call_1", type: "custom", custom: { name: "apply_patch", input: PATCH } };
    expect(customCallAsFunction(sent, "messages[1].tool_calls[0]")).toEqual({
      id: "call_1",
      type: "function",
      function: { name: "apply_patch", arguments: { input: PATCH } },
    });
    expect(() => customCallAsFunction({ type: "custom", custom: { name: "apply_patch" } }, "c")).toThrow(
      "c.custom.input",
    );
  });

  it("can be the forced choice", () => {
    expect(customToolChoiceAsFunction({ type: "custom", custom: { name: "apply_patch" } })).toEqual({
      type: "function",
      function: { name: "apply_patch" },
    });
    expect(customToolChoiceAsFunction("auto")).toBe("auto");
  });
});
