import { describe, expect, it } from "vitest";
import type { SessionEntry } from "../../config/sessions.js";
import { isAgentIdDerivedFromAcpSessionKey } from "./agent.js";

function acpEntry(agent: string): SessionEntry {
  return {
    sessionId: "session-1",
    updatedAt: 1,
    acp: {
      backend: "acpx",
      agent,
      runtimeSessionName: "runtime-1",
      mode: "persistent",
      state: "idle",
      lastActivityAt: 1,
    },
  };
}

describe("isAgentIdDerivedFromAcpSessionKey", () => {
  it("accepts the harness id restated from its own ACP session key", () => {
    expect(
      isAgentIdDerivedFromAcpSessionKey(
        "claude",
        "agent:claude:acp:403fecbc-91a3-468c-bc2e-5ca30ac3ac0a",
        acpEntry("claude"),
      ),
    ).toBe(true);
    expect(
      isAgentIdDerivedFromAcpSessionKey("codex", "agent:codex:acp:abc", acpEntry("codex")),
    ).toBe(true);
  });

  it("keeps strict validation for harness ids without a matching ACP key", () => {
    expect(isAgentIdDerivedFromAcpSessionKey("claude", undefined, acpEntry("claude"))).toBe(false);
    expect(isAgentIdDerivedFromAcpSessionKey("claude", "", acpEntry("claude"))).toBe(false);
    expect(
      isAgentIdDerivedFromAcpSessionKey("claude", "agent:codex:acp:abc", acpEntry("codex")),
    ).toBe(false);
    expect(
      isAgentIdDerivedFromAcpSessionKey("claude", "agent:claude:subagent:abc", acpEntry("claude")),
    ).toBe(false);
    expect(
      isAgentIdDerivedFromAcpSessionKey("main", "agent:main:aa:chat-1", acpEntry("main")),
    ).toBe(false);
    expect(isAgentIdDerivedFromAcpSessionKey("claude", "agent:claude:acp:abc", undefined)).toBe(
      false,
    );
    expect(
      isAgentIdDerivedFromAcpSessionKey("claude", "agent:claude:acp:abc", acpEntry("codex")),
    ).toBe(false);
    expect(
      isAgentIdDerivedFromAcpSessionKey(
        "passthrough",
        "agent:passthrough:acp:abc",
        acpEntry("passthrough"),
      ),
    ).toBe(false);
    expect(
      isAgentIdDerivedFromAcpSessionKey("engram", "agent:engram:acp:abc", acpEntry("engram")),
    ).toBe(false);
  });
});
