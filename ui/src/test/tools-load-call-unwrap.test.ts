import { describe, expect, it } from "vitest";
import { unwrapToolsLoadCall } from "@/lib/tools-loaded";

describe("unwrapToolsLoadCall (#807)", () => {
  it("names the one tool a tools_load carries a call for, with that call as its arguments", () => {
    expect(unwrapToolsLoadCall("tools_load", { tools: ["write"], call: { path: "a.md" } })).toEqual({
      toolName: "write",
      args: { path: "a.md" },
    });
    expect(unwrapToolsLoadCall("tools_load", { tools: " write ", call: {} })).toEqual({
      toolName: "write",
      args: {},
    });
  });

  it("passes everything else through unchanged", () => {
    const plain = { tools: ["write"] };
    const two = { tools: ["write", "read"], call: {} };
    const withToolset = { tools: ["write"], toolsets: ["web"], call: {} };
    const notAnObject = { tools: ["write"], call: "x" };

    expect(unwrapToolsLoadCall("tools_load", plain)).toEqual({ toolName: "tools_load", args: plain });
    expect(unwrapToolsLoadCall("tools_load", two)).toEqual({ toolName: "tools_load", args: two });
    expect(unwrapToolsLoadCall("tools_load", withToolset)).toEqual({ toolName: "tools_load", args: withToolset });
    expect(unwrapToolsLoadCall("tools_load", notAnObject)).toEqual({ toolName: "tools_load", args: notAnObject });
    expect(unwrapToolsLoadCall("write", { call: {} })).toEqual({ toolName: "write", args: { call: {} } });
    expect(unwrapToolsLoadCall("tools_load", undefined)).toEqual({ toolName: "tools_load", args: undefined });
  });
});
