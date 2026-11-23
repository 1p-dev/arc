import { afterEach, describe, expect, it } from "vitest";
import { clearAgentRunContext, registerAgentRunContext } from "../infra/agent-events.js";
import { setSubagentsConfigOverride } from "./player-one-tools.subagents.test-harness.js";
import { resolveSubagentReach } from "./subagent-reach.js";
import { createSubagentsTool } from "./tools/subagents-tool.js";

/**
 * Positional reach is granted only to a run that says what it is: an embedded
 * run names its sandbox and its run id. A tool built without them (the HTTP
 * `/tools/invoke` route, a skill command's inline tool call) cannot show it is
 * not sandboxed or driven by a remote peer, so it keeps the narrow reach.
 */

const MAIN = "agent:main:main";

afterEach(() => {
  clearAgentRunContext("run-peer");
});

describe("resolveSubagentReach", () => {
  it.each([
    ["nothing said", {}],
    ["no run id", { sandboxed: false }],
    ["no sandbox flag", { runId: "run-own" }],
    ["sandboxed", { sandboxed: true, runId: "run-own" }],
  ])("a run that cannot show it is the operator's own keeps the narrow reach: %s", (_name, facts) => {
    expect(resolveSubagentReach({ sessionKey: MAIN, ...facts })).toBe("children");
  });

  it("an embedded run that names no sandbox and a run id reaches every session below", () => {
    expect(resolveSubagentReach({ sessionKey: MAIN, sandboxed: false, runId: "run-own" })).toBe("descendants");
  });

  it("a remote peer's turn keeps the narrow reach even when it names both", () => {
    registerAgentRunContext("run-peer", { sessionKey: MAIN, inputProvenance: { kind: "remote_peer" } });
    expect(resolveSubagentReach({ sessionKey: MAIN, sandboxed: false, runId: "run-peer" })).toBe("children");
  });

  // A harness agent's session of this installation is not a remote peer: the turn its report starts reaches the
  // tree as a teammate's message does (23 Nov 2026, a reply from a harness on a paired computer).
  it("a turn a harness agent's report started reaches every session below", () => {
    registerAgentRunContext("run-peer", {
      sessionKey: MAIN,
      inputProvenance: {
        kind: "remote_peer",
        sourceChannel: "mcp",
        remoteAuthor: { kind: "agent", displayName: "Hawk", peerId: "mcp:agent:hawk:acp:8c1d2e3f" },
        origin: "operator",
      },
    });
    expect(resolveSubagentReach({ sessionKey: MAIN, sandboxed: false, runId: "run-peer" })).toBe("descendants");
  });
});

describe("a tool built without its run's facts", () => {
  it("may not look deeper than its own children (the /tools/invoke and inline-action paths)", async () => {
    setSubagentsConfigOverride({ session: { mainKey: "main", scope: "per-sender" } });
    const result = await createSubagentsTool({ agentSessionKey: MAIN }).execute("call-invoke", {
      action: "list",
      above: 8,
    });
    expect(result.details).toMatchObject({ status: "forbidden", action: "list" });
  });
});
