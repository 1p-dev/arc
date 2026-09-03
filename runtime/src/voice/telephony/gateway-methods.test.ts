import { describe, expect, it, vi } from "vitest";
import type { VoiceSessionRecord } from "../sessions.js";
import { createPhoneLineEndHandler } from "./gateway-methods.js";

const live: VoiceSessionRecord = {
  agentId: "main",
  callId: "vapi-1",
  instanceId: "inst",
  sessionKey: "agent:main:main",
  transport: "telephony",
  startedAt: "",
  updatedAt: "",
  metadata: { lineId: "line_1", direction: "inbound", provider: "vapi" },
};

function call(params: Record<string, unknown> | undefined, scopes: string[] | undefined, overrides = {}) {
  const respond = vi.fn();
  const endTelephonyCall = vi.fn(async () => ({ ended: true }));
  const handler = createPhoneLineEndHandler({
    getVoiceSession: vi.fn((lookup: { sessionKey?: string }) =>
      lookup.sessionKey === "agent:main:main" ? live : undefined,
    ),
    endTelephonyCall,
    ...overrides,
  });
  return handler({ params, respond, client: scopes ? { connect: { scopes } } : null }).then(() => ({
    respond,
    endTelephonyCall,
  }));
}

describe("phoneLine.end", () => {
  it("is owner-only", async () => {
    const { respond, endTelephonyCall } = await call({ sessionKey: "agent:main:main" }, ["operator.write"]);
    expect(respond).toHaveBeenCalledWith(false, undefined, expect.objectContaining({ code: "phone_line_owner_only" }));
    expect(endTelephonyCall).not.toHaveBeenCalled();
    const anonymous = await call({ sessionKey: "agent:main:main" }, undefined);
    expect(anonymous.respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ code: "phone_line_owner_only" }),
    );
  });

  it("needs a session key and a live telephone call on it", async () => {
    const missing = await call({}, ["operator.admin"]);
    expect(missing.respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ code: "phone_line_missing_session" }),
    );
    const none = await call({ sessionKey: "agent:main:other" }, ["operator.admin"]);
    expect(none.respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ code: "phone_line_no_live_call" }),
    );
  });

  it("ends the live call through the one exit, asking the provider", async () => {
    const { respond, endTelephonyCall } = await call({ sessionKey: "agent:main:main" }, ["operator.admin"]);
    expect(endTelephonyCall).toHaveBeenCalledWith({ session: live, reason: "operator", askProvider: true });
    expect(respond).toHaveBeenCalledWith(true, { ended: true, callId: "vapi-1", lineId: "line_1" });
  });
});
