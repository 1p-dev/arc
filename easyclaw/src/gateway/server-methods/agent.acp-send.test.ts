import { describe, expect, it } from "vitest";
import { isAgentIdDerivedFromAcpSessionKey } from "./agent.js";

describe("isAgentIdDerivedFromAcpSessionKey", () => {
  it("accepts the harness id restated from its own ACP session key", () => {
    expect(
      isAgentIdDerivedFromAcpSessionKey(
        "claude",
        "agent:claude:acp:403fecbc-91a3-468c-bc2e-5ca30ac3ac0a",
      ),
    ).toBe(true);
    expect(isAgentIdDerivedFromAcpSessionKey("codex", "agent:codex:acp:abc")).toBe(true);
  });

  it("keeps strict validation for harness ids without a matching ACP key", () => {
    expect(isAgentIdDerivedFromAcpSessionKey("claude", undefined)).toBe(false);
    expect(isAgentIdDerivedFromAcpSessionKey("claude", "")).toBe(false);
    expect(isAgentIdDerivedFromAcpSessionKey("claude", "agent:codex:acp:abc")).toBe(false);
    expect(isAgentIdDerivedFromAcpSessionKey("claude", "agent:claude:subagent:abc")).toBe(false);
    expect(isAgentIdDerivedFromAcpSessionKey("main", "agent:main:aa:chat-1")).toBe(false);
  });
});
