/**
 * The carried-call rule every transcript reader asks (`readCarriedToolCall`): a `tools_load` carrying one name, no
 * toolset and an object `call` ran that tool, and nothing else did. The card rebuild dropped every card shown this
 * way while it read only the outer name (mai, 2026-11-09); the chat UI reads this same module by path.
 */

import { describe, expect, it } from "vitest";
import { buildToolsLoadCallArgs, readCarriedToolCall, TOOLS_LOAD_NAME } from "./tools-load-call.js";

describe("readCarriedToolCall", () => {
  it("reads the guard's own shape as the call it ran, a lone name given as a string too", () => {
    const args = { title: "Admin on the management account?", components: [] };
    expect(readCarriedToolCall(TOOLS_LOAD_NAME, buildToolsLoadCallArgs("ui_show", args))).toEqual({
      name: "ui_show",
      args,
    });
    expect(readCarriedToolCall("tools_load", { tools: " ui_update ", call: { uiId: "ui_x", close: true } })).toEqual({
      name: "ui_update",
      args: { uiId: "ui_x", close: true },
    });
  });

  it("reads nothing for a call that did not run, or for any other tool", () => {
    const call = { uiId: "ui_x" };
    for (const params of [
      { tools: ["ui_show", "todo"], call },
      { tools: ["ui_show"], toolsets: ["cards"], call },
      { tools: ["ui_show"] },
      { tools: ["ui_show"], call: "x" },
      { tools: ["ui_show"], call: [call] },
      { tools: [], call },
      { tools: ["  "], call },
      undefined,
      null,
    ]) {
      expect(readCarriedToolCall(TOOLS_LOAD_NAME, params)).toBeUndefined();
    }
    expect(readCarriedToolCall("ui_show", { tools: ["ui_show"], call })).toBeUndefined();
    expect(readCarriedToolCall(undefined, { tools: ["ui_show"], call })).toBeUndefined();
  });
});
