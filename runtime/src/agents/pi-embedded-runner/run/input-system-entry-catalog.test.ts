import { describe, expect, it } from "vitest";
import { resolveEngramSessionContextCatalogIdentity } from "./input-system-entry-catalog.js";

describe("Engram system-entry catalogue wiring", () => {
  it("records only canonical Engram context metadata", () => {
    const input = {
      type: "engram-session-context" as const,
      text: "private injected Memory Space contents",
      data: { memorySlug: "legal-memory" },
      idempotencyKey: "engram:context:run-1",
    };
    const identity = resolveEngramSessionContextCatalogIdentity({
      agentId: "engram",
      sessionKey: "agent:engram:sleep:legal-memory:run-1",
      sessionId: "session-1",
      input,
    });
    expect(identity).toEqual({
      sessionKey: "agent:engram:sleep:legal-memory:run-1",
      sessionId: "session-1",
      memorySlug: "legal-memory",
    });
    expect(JSON.stringify(identity)).not.toContain(input.text);
  });

  it("ignores non-Engram agents and other typed system entries", () => {
    expect(
      resolveEngramSessionContextCatalogIdentity({
        agentId: "main",
        sessionKey: "agent:main:chat-1",
        sessionId: "session-1",
        input: {
          type: "engram-session-context",
          text: "context",
          data: { memorySlug: "legal-memory" },
          idempotencyKey: "context-1",
        },
      }),
    ).toBeUndefined();
    expect(
      resolveEngramSessionContextCatalogIdentity({
        agentId: "engram",
        sessionKey: "agent:engram:sleep:legal-memory:run-1",
        sessionId: "session-1",
        input: {
          type: "system-notice",
          text: "health check",
          idempotencyKey: "health-1",
        },
      }),
    ).toBeUndefined();
  });
});
