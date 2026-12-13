import { describe, expect, it, vi } from "vitest";

vi.mock("../../gateway/system-entry.js", () => ({
  appendSystemEntryInSessionLane: vi.fn(async () => ({ ok: true, messageId: "m" })),
}));

import type { VoiceSessionRecord } from "../sessions.js";
import { endTelephonyCall } from "./exit.js";
import type { PhoneLineRecord } from "./line-store.js";
import { resolveTelephonyTurn, type TelephonyResolverDeps } from "./resolver.js";

/**
 * The control URL is captured per call from `call.monitor.controlUrl` and is
 * never carried from an earlier call on the same chat, nor across a boot
 * rehydrate (the calls table does not keep it); a call without one is not
 * posted to at all. Suspected on mai (2026-09-03, call 01a0683c): Vapi
 * answered 400 to "end" after a restart on the operator's main chat.
 */
const line: PhoneLineRecord = {
  lineId: "line_1",
  agentId: "main",
  provider: "vapi",
  mode: "brain",
  numbers: ["+442079460000"],
  operatorNumbers: ["+447400123456"],
  apiKeyId: "ak_1",
  keyPrefix: "ek_",
  legacyPlaintextSecret: false,
  createdAt: 1,
  updatedAt: 1,
  control: { url: "{{controlUrl}}", actions: { end: { type: "end-call" } } },
};

function record(overrides: Partial<VoiceSessionRecord>): VoiceSessionRecord {
  return {
    agentId: "main",
    callId: "vapi-1",
    instanceId: "inst-1",
    sessionKey: "agent:main:main",
    transport: "telephony",
    startedAt: "",
    updatedAt: "",
    metadata: { lineId: "line_1", direction: "inbound", from: "+447400123456", provider: "vapi" },
    ...overrides,
  } as VoiceSessionRecord;
}

/** A registry with one live session slot, updated the way the real one is. */
function registry() {
  let live: VoiceSessionRecord | undefined;
  const deps: TelephonyResolverDeps = {
    now: () => 1_000,
    getVoiceSession: vi.fn((lookup: { callId?: string; sessionKey?: string }) =>
      live && (lookup.callId ? live.callId === lookup.callId : live.sessionKey === lookup.sessionKey)
        ? live
        : undefined,
    ) as never,
    startVoiceSession: vi.fn((input) => {
      live = record({
        callId: input.callId,
        sessionKey: input.sessionKey,
        metadata: input.metadata,
        instanceId: `inst-${input.callId}`,
      });
      return live;
    }),
    touchVoiceSession: vi.fn(() => live),
    rebindVoiceSessionCall: vi.fn(),
    updateVoiceSessionMetadata: vi.fn((_key: string, patch: Record<string, unknown>) => {
      if (live) {
        live = { ...live, metadata: { ...live.metadata, ...patch } };
      }
      return live;
    }),
    hasActiveVoiceCall: vi.fn(() => Boolean(live)),
    moveVoiceSessionToChat: vi.fn(),
    armVoiceSessionPreparationLease: vi.fn(),
    appendSystemEntryInSessionLane: vi.fn(async () => ({ ok: true, messageId: "m1" })),
    ensureChat: vi.fn(async () => ({ created: false, sessionId: "sid" })),
    insertCall: vi.fn(),
    bindCallProviderId: vi.fn(() => true),
    stampCallTurn: vi.fn(() => true),
    updateCallSessionKey: vi.fn(() => true),
    readOwnerPin: vi.fn(async () => undefined),
    evaluateOwnerPinAttempt: vi.fn(async () => ({
      status: "unset" as const,
      replacementText: "No phone PIN is set.",
    })),
  };
  return { deps, live: () => live, end: () => (live = undefined) };
}

function body(callId: string, controlUrl?: string) {
  return {
    messages: [{ role: "user", content: "hello" }],
    call: {
      id: callId,
      type: "inboundPhoneCall",
      customer: { number: "+447400123456" },
      phoneNumber: { number: "+442079460000" },
      ...(controlUrl ? { monitor: { controlUrl } } : {}),
    },
  };
}

describe("the call's chat exists before anything is written to it", () => {
  it("bears a stranger's per-call chat on the first turn, before the started marker, and not again on the next", async () => {
    const r = registry();
    const order: string[] = [];
    r.deps.ensureChat = vi.fn(async (params: { sessionKey: string }) => {
      order.push(`chat:${params.sessionKey}`);
      return { created: true, sessionId: "sid" };
    }) as never;
    r.deps.appendSystemEntryInSessionLane = vi.fn(async (params: { sessionKey: string; type: string }) => {
      order.push(`entry:${params.type}`);
      return { ok: true, messageId: "m" };
    }) as never;
    const first = await resolveTelephonyTurn({
      line,
      body: body("call-S", "https://c.vapi.ai/call-S/control"),
      deps: r.deps,
    });
    expect(first.kind).toBe("turn");
    expect(order[0]).toBe("chat:agent:main:voice:call-S");
    expect(order.indexOf("chat:agent:main:voice:call-S")).toBeLessThan(order.indexOf("entry:mode-change"));
    await resolveTelephonyTurn({ line, body: body("call-S", "https://c.vapi.ai/call-S/control"), deps: r.deps });
    expect(order.filter((step) => step.startsWith("chat:"))).toHaveLength(1);
  });
});

describe("the control URL is this call's", () => {
  it("binds each call's own URL on its first turn, never the previous call's on the same chat", async () => {
    const r = registry();
    await resolveTelephonyTurn({ line, body: body("call-A", "https://c.vapi.ai/call-A/control"), deps: r.deps });
    expect(r.live()?.metadata?.controlUrl).toBe("https://c.vapi.ai/call-A/control");
    r.end();
    await resolveTelephonyTurn({ line, body: body("call-B", "https://c.vapi.ai/call-B/control"), deps: r.deps });
    expect(r.live()?.callId).toBe("call-B");
    expect(r.live()?.metadata?.controlUrl).toBe("https://c.vapi.ai/call-B/control");
  });

  it("takes the URL from a later turn when the first carried none (a call rehydrated at boot has none)", async () => {
    const r = registry();
    await resolveTelephonyTurn({ line, body: body("call-C"), deps: r.deps });
    expect(r.live()?.metadata?.controlUrl).toBeUndefined();
    await resolveTelephonyTurn({ line, body: body("call-C", "https://c.vapi.ai/call-C/control"), deps: r.deps });
    expect(r.live()?.metadata?.controlUrl).toBe("https://c.vapi.ai/call-C/control");
  });

  it("posts the end action to the bound URL, and refuses to post anywhere when the call has none", async () => {
    const posted: string[] = [];
    const control = vi.fn(async (params: { vars: { controlUrl?: string } }) => {
      posted.push(params.vars.controlUrl ?? "<none>");
      return { ok: true as const, status: 200, response: "" };
    });
    const exitDeps = {
      getPhoneLine: () => line,
      runPhoneLineControl: control,
      endVoiceSession: (lookup: { callId: string }) => record({ callId: lookup.callId }),
      recordVoiceCallEnded: vi.fn(),
      endCallRecord: vi.fn(),
      findOpenCall: () => undefined,
    } as never;
    await endTelephonyCall({
      session: record({
        callId: "call-B",
        metadata: {
          lineId: "line_1",
          provider: "vapi",
          direction: "inbound",
          controlUrl: "https://c.vapi.ai/call-B/control",
        },
      }),
      reason: "operator",
      askProvider: true,
      deps: exitDeps,
    });
    expect(posted).toEqual(["https://c.vapi.ai/call-B/control"]);
    // No URL: the rendered request would post to nowhere, so the recipe refuses locally.
    const { renderControlRequest } = await import("./control.js");
    const rendered = renderControlRequest(line.control!, "end", { callId: "call-D" });
    expect(rendered.ok).toBe(false);
    expect(rendered.ok === false && rendered.error).toMatch(/control URL/i);
  });
});
