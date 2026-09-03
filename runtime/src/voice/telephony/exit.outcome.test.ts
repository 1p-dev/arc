import { describe, expect, it, vi } from "vitest";
import type { VoiceSessionRecord } from "../sessions.js";
import { endTelephonyCall, TELEPHONY_OUTCOME_BY_REASON, TELEPHONY_OUTCOME_PROVIDER_REFUSED } from "./exit.js";

/**
 * The operator pressed Hang up on mai (2026-09-03, call 01a0683c); Vapi
 * answered 400 to "end"; the chat closed the call as "operator-hung-up" and
 * the phone stayed up. The ended card must say the provider refused, and the
 * journal must carry the provider's own words, bounded.
 */
function session(): VoiceSessionRecord {
  return {
    agentId: "main",
    sessionKey: "agent:main:main",
    callId: "call-1",
    instanceId: "inst-1",
    transport: "telephony",
    startedAt: 1,
    lastActivityAt: 1,
    metadata: {
      lineId: "line_1",
      provider: "vapi",
      direction: "inbound",
      controlUrl: "https://x.vapi.ai/call-1/control",
    },
  } as unknown as VoiceSessionRecord;
}

function deps(control: { ok: boolean; status?: number; response?: string; error?: string }) {
  const recorded: unknown[] = [];
  return {
    recorded,
    deps: {
      getPhoneLine: () => ({
        lineId: "line_1",
        control: { url: "{{controlUrl}}", actions: { end: { type: "end-call" } } },
      }),
      runPhoneLineControl: vi.fn(async () =>
        control.ok
          ? { ok: true as const, status: 200, response: "" }
          : {
              ok: false as const,
              error: control.error ?? "refused",
              status: control.status,
              response: control.response,
            },
      ),
      endVoiceSession: () => session(),
      recordVoiceCallEnded: (_ended: unknown, options: unknown) => {
        recorded.push(options);
      },
      endCallRecord: () => undefined,
      findOpenCall: () => undefined,
    } as never,
  };
}

describe("ending a telephone call when the provider refuses", () => {
  it("records the refused outcome on the ended marker instead of a clean end", async () => {
    const { deps: d, recorded } = deps({
      ok: false,
      status: 400,
      response: '{"message":"call is not active"}',
      error: 'The provider answered 400 to "end".',
    });
    const result = await endTelephonyCall({ session: session(), reason: "operator", askProvider: true, deps: d });
    expect(result.ended).toBe(true);
    expect(result.provider?.ok).toBe(false);
    expect(recorded).toEqual([{ outcome: TELEPHONY_OUTCOME_PROVIDER_REFUSED }]);
  });

  it("keeps the reason's outcome when the provider ends the call", async () => {
    const { deps: d, recorded } = deps({ ok: true });
    await endTelephonyCall({ session: session(), reason: "operator", askProvider: true, deps: d });
    expect(recorded).toEqual([{ outcome: TELEPHONY_OUTCOME_BY_REASON.operator }]);
  });

  it("keeps the reason's outcome when the provider was not asked", async () => {
    const { deps: d, recorded } = deps({ ok: false, status: 400 });
    await endTelephonyCall({ session: session(), reason: "webhook", deps: d });
    expect(recorded).toEqual([{ outcome: TELEPHONY_OUTCOME_BY_REASON.webhook }]);
  });
});
