import { describe, expect, it } from "vitest";
import type { SessionEntry } from "../../config/sessions.js";
import { agentHandlers, isAgentIdDerivedFromAcpSessionKey } from "./agent.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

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
    expect(isAgentIdDerivedFromAcpSessionKey("codex", "agent:codex:acp:abc", acpEntry("codex"))).toBe(true);
  });

  it("keeps strict validation for harness ids without a matching ACP key", () => {
    expect(isAgentIdDerivedFromAcpSessionKey("claude", undefined, acpEntry("claude"))).toBe(false);
    expect(isAgentIdDerivedFromAcpSessionKey("claude", "", acpEntry("claude"))).toBe(false);
    expect(isAgentIdDerivedFromAcpSessionKey("claude", "agent:codex:acp:abc", acpEntry("codex"))).toBe(false);
    expect(isAgentIdDerivedFromAcpSessionKey("claude", "agent:claude:subagent:abc", acpEntry("claude"))).toBe(false);
    expect(isAgentIdDerivedFromAcpSessionKey("main", "agent:main:aa:chat-1", acpEntry("main"))).toBe(false);
    expect(isAgentIdDerivedFromAcpSessionKey("claude", "agent:claude:acp:abc", undefined)).toBe(false);
    expect(isAgentIdDerivedFromAcpSessionKey("claude", "agent:claude:acp:abc", acpEntry("codex"))).toBe(false);
    expect(isAgentIdDerivedFromAcpSessionKey("passthrough", "agent:passthrough:acp:abc", acpEntry("passthrough"))).toBe(
      false,
    );
    expect(isAgentIdDerivedFromAcpSessionKey("engram", "agent:engram:acp:abc", acpEntry("engram"))).toBe(false);
  });

  it("refuses sessionOverrides.runOn when agent request omits sessionKey rather than running natively", async () => {
    const response = await new Promise<{ ok: boolean; error?: { message?: string } }>((resolve) => {
      void agentHandlers.agent({
        req: { type: "req", id: "1", method: "agent", params: {} },
        params: {
          message: "hello",
          idempotencyKey: "idem-no-session-key",
          sessionOverrides: { runOn: "claude" },
        },
        client: {
          connect: {
            client: { id: "player-one-control-ui", version: "1.0.0", platform: "web", mode: "ui" },
            role: "operator",
            scopes: ["operator.admin"],
          },
        } as unknown as GatewayRequestHandlerOptions["client"],
        isWebchatConnect: () => false,
        respond: (ok: boolean, _payload?: unknown, error?: { message?: string }) => resolve({ ok, error }),
        context: {
          dedupe: new Map(),
          logGateway: { info: () => {}, warn: () => {}, error: () => {} },
        } as unknown as GatewayRequestHandlerOptions["context"],
      });
    });
    expect(response.ok).toBe(false);
    expect(response.error?.message).toContain("Nothing was started");
  });
});
