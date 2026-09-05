import { describe, expect, it } from "vitest";
import { buildTurnAllowDropLog } from "./turn-allow-drop.js";

const ROLE_TOOLS = [
  "teammate",
  "context_search",
  "skills_load",
  "tools_search",
  "tools_load",
  "oc_vault",
  "save_memory",
  "todo",
  "read",
  "edit",
  "exec",
  "timer",
];

describe("the per-turn allow filter's drop line", () => {
  it("says nothing when every requested name was dispatchable", () => {
    expect(
      buildTurnAllowDropLog({
        dropped: [],
        senderIsOwner: true,
        toolsEnabled: true,
        agentId: "main",
        sessionKey: "agent:main:main",
      }),
    ).toBeNull();
  });

  it("warns, unchanged, when a live tool set is simply missing a name", () => {
    const log = buildTurnAllowDropLog({
      dropped: ["flow_describe"],
      senderIsOwner: true,
      toolsEnabled: true,
      agentId: "main",
      sessionKey: "agent:main:dashboard:23ddf091",
    });

    expect(log?.level).toBe("warn");
    expect(log?.message).toBe(
      "tiered-tools-visibility: 1 loaded/role tool(s) requested but NOT dispatchable this run" +
        " (not in the live tool set: unregistered, sandbox-stripped, or policy-clamped)" +
        ' -> [flow_describe]. They will return "Tool not found" if called. ' +
        "agent=main session=agent:main:dashboard:23ddf091",
    );
  });

  it("warns, unchanged, when an owner-only name was stripped for a non-owner sender", () => {
    const log = buildTurnAllowDropLog({
      dropped: ["connections"],
      senderIsOwner: false,
      toolsEnabled: true,
      agentId: "main",
      sessionKey: "agent:main:dashboard:23ddf091",
    });

    expect(log?.level).toBe("warn");
    expect(log?.message).toContain("(owner-only, stripped for non-owner sender: connections)");
  });

  // The reading that cost two lanes a day. On a turn built with no tools at all
  // -- a tool-free typed system-entry turn, or a model with no tool support --
  // every force-loaded name drops by construction, and the count matches
  // `[tools-visibility] force=N` exactly. Reporting that as a registry fault
  // sent the 0.3.193 shakedown lane, and then the event-loop lane, into the
  // tool-loading registry-desync history for a defect that was not there.
  it("names the empty tool set instead of blaming the registry", () => {
    const log = buildTurnAllowDropLog({
      dropped: ROLE_TOOLS,
      senderIsOwner: true,
      toolsEnabled: false,
      agentId: "main",
      sessionKey: "agent:main:cron:2ae5bc7c",
    });

    expect(log?.message).toContain("(tools are disabled for this run:");
    expect(log?.message).not.toContain("not in the live tool set");
    expect(log?.message).not.toContain("unregistered, sandbox-stripped, or policy-clamped");
    // Still names every name and the session, so the divergence is never silent.
    expect(log?.message).toContain("12 loaded/role tool(s)");
    expect(log?.message).toContain("[teammate, context_search,");
    expect(log?.message).toContain("session=agent:main:cron:2ae5bc7c");
  });

  it("does not blame the owner-only strip either when the run has no tools", () => {
    const log = buildTurnAllowDropLog({
      dropped: [...ROLE_TOOLS, "connections"],
      senderIsOwner: false,
      toolsEnabled: false,
      agentId: "main",
      sessionKey: "agent:main:dashboard:23ddf091",
    });

    // `connections` IS owner-only, and with a non-owner sender the old order
    // reached for that reason first -- which is how several of the shakedown's
    // "owner-only" occurrences were really tool-free turns wearing the wrong
    // label.
    expect(log?.message).not.toContain("owner-only");
    expect(log?.message).toContain("(tools are disabled for this run:");
  });

  it("keeps the expected empty set off the warn class", () => {
    // Every tool-free typed turn produces this line, on a per-turn hot path.
    // It is expected by construction, so it belongs at debug; a real divergence
    // still warns.
    expect(
      buildTurnAllowDropLog({
        dropped: ROLE_TOOLS,
        senderIsOwner: true,
        toolsEnabled: false,
        agentId: "main",
        sessionKey: "agent:main:cron:2ae5bc7c",
      })?.level,
    ).toBe("debug");
    expect(
      buildTurnAllowDropLog({
        dropped: ["flow_describe"],
        senderIsOwner: true,
        toolsEnabled: true,
        agentId: "main",
        sessionKey: "agent:main:main",
      })?.level,
    ).toBe("warn");
  });
});
