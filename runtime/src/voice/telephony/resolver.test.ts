import { describe, expect, it, vi } from "vitest";

// The registry's transcript writer is doubled at the module the registry
// imports; the resolver's own append goes through the injected dep below.
vi.mock("../../gateway/system-entry.js", () => ({
  appendSystemEntryInSessionLane: vi.fn(async () => ({ ok: true, messageId: "m" })),
}));

import type { VoiceSessionRecord } from "../sessions.js";
import { endVoiceSession, getVoiceSession, startVoiceSession } from "../sessions.js";
import type { PhoneLineRecord } from "./line-store.js";
import {
  LAST_REPLY_METADATA_KEY,
  recordTelephonyReply,
  resolveTelephonyTurn,
  TELEPHONY_GREETING_TEXT,
  type TelephonyResolverDeps,
} from "./resolver.js";

const line: PhoneLineRecord = {
  lineId: "line_1",
  agentId: "main",
  provider: "vapi",
  mode: "brain",
  numbers: ["+442079460000"],
  operatorNumbers: ["+447400123456"],
  // The older cases below expect a per-call chat for a stranger; say so rather than rely on the default.
  callerChats: "per-call",
  apiKeyId: "ak_1",
  keyPrefix: "ek_",
  legacyPlaintextSecret: false,
  createdAt: 1,
  updatedAt: 1,
};

function session(overrides: Partial<VoiceSessionRecord>): VoiceSessionRecord {
  return {
    agentId: "main",
    callId: "vapi-1",
    instanceId: "inst-1",
    sessionKey: "agent:main:voice:vapi-1",
    transport: "telephony",
    startedAt: "",
    updatedAt: "",
    metadata: { lineId: "line_1", direction: "inbound", from: "+447700900123", to: "+442079460000", provider: "vapi" },
    ...overrides,
  };
}

/** A fake registry: every dep is a spy, and startVoiceSession echoes its input as a record. */
function deps(overrides: Partial<TelephonyResolverDeps> = {}): TelephonyResolverDeps {
  return {
    now: () => 1_000,
    getVoiceSession: vi.fn(() => undefined),
    startVoiceSession: vi.fn((input) =>
      session({
        agentId: input.agentId,
        callId: input.callId,
        sessionKey: input.sessionKey,
        transport: input.transport,
        startedByOrigin: input.startedByOrigin,
        startedByOperatorId: input.startedByOperatorId,
        metadata: input.metadata,
        instanceId: "inst-new",
      }),
    ),
    touchVoiceSession: vi.fn(),
    rebindVoiceSessionCall: vi.fn(),
    updateVoiceSessionMetadata: vi.fn(),
    moveVoiceSessionToChat: vi.fn(),
    hasActiveVoiceCall: vi.fn(() => false),
    armVoiceSessionPreparationLease: vi.fn(),
    appendSystemEntryInSessionLane: vi.fn(async () => ({ ok: true, messageId: "m1" })),
    ensureChat: vi.fn(async () => ({ created: false, sessionId: "sid" })),
    insertCall: vi.fn(),
    bindCallProviderId: vi.fn(() => true),
    stampCallTurn: vi.fn(() => true),
    updateCallSessionKey: vi.fn(() => true),
    readOwnerPin: vi.fn(async () => undefined),
    evaluateOwnerPinAttempt: vi.fn(async () => ({ status: "unset" as const, replacementText: "" })),
    ...overrides,
  };
}

function vapiBody(overrides: Record<string, unknown> = {}) {
  return {
    messages: [
      { role: "system", content: "sys" },
      { role: "assistant", content: "Hello, how can I help?" },
      { role: "user", content: "I would like to book an appointment." },
    ],
    call: {
      id: "vapi-1",
      type: "inboundPhoneCall",
      customer: { number: "+447700900123" },
      phoneNumber: { number: "+442079460000" },
      monitor: { controlUrl: "https://c.vapi.ai/vapi-1/control" },
    },
    ...overrides,
  };
}

describe("resolveTelephonyTurn: first turn", () => {
  it("refuses a request without a call id, naming where it looked", async () => {
    const plan = await resolveTelephonyTurn({ line, body: { messages: [] }, deps: deps() });
    expect(plan).toMatchObject({ kind: "refused", status: 400, code: "telephony_call_id_missing" });
    expect(plan.kind === "refused" && plan.message).toContain("call.id");
  });

  it("gives an unknown caller a per-call chat, records the call and appends the started entry", async () => {
    const d = deps();
    const plan = await resolveTelephonyTurn({ line, body: vapiBody(), deps: d });
    expect(plan.kind).toBe("turn");
    if (plan.kind !== "turn") {
      return;
    }
    expect(d.startVoiceSession).toHaveBeenCalledWith({
      agentId: "main",
      sessionKey: "agent:main:voice:vapi-1",
      callId: "vapi-1",
      transport: "telephony",
      // A phone line is outside, the operator's own number included (T-inside-rule, item 26). A caller's kind is phone (A-1127-14).
      startedByOrigin: "phone",
      metadata: {
        lineId: "line_1",
        direction: "inbound",
        from: "+447700900123",
        to: "+442079460000",
        provider: "vapi",
        controlUrl: "https://c.vapi.ai/vapi-1/control",
        providerGreeted: true,
      },
    });
    expect(d.insertCall).toHaveBeenCalledWith(
      expect.objectContaining({
        providerCallId: "vapi-1",
        lineId: "line_1",
        sessionKey: "agent:main:voice:vapi-1",
        transport: "telephony",
        direction: "inbound",
        from: "+447700900123",
        to: "+442079460000",
        startedAt: 1_000,
        lastTurnAt: 1_000,
      }),
    );
    expect(d.appendSystemEntryInSessionLane).toHaveBeenCalledTimes(1);
    const started = vi.mocked(d.appendSystemEntryInSessionLane).mock.calls[0]?.[0] as Record<string, unknown>;
    expect(started).toMatchObject({
      sessionKey: "agent:main:voice:vapi-1",
      type: "mode-change",
      rollupKey: "voice:call-state",
      data: expect.objectContaining({
        event: "call-started",
        callId: "vapi-1",
        transport: "telephony",
        startedByOrigin: "phone",
        lineId: "line_1",
        direction: "inbound",
      }),
    });
    expect(started.data).not.toHaveProperty("startedByOperatorId");
    expect(String(started.text)).toMatch(/^Telephone call started: replies on this session are now spoken aloud\./);
    expect(d.armVoiceSessionPreparationLease).toHaveBeenCalledWith(
      expect.objectContaining({ callId: "vapi-1" }),
      180_000,
    );
    expect(plan).toMatchObject({
      sessionKey: "agent:main:voice:vapi-1",
      agentId: "main",
      callId: "vapi-1",
      firstTurn: true,
      greeting: false,
      bargeIn: false,
      words: "I would like to book an appointment.",
      senderLabel: "Caller (+447700900123)",
    });
    // The run's message is the untrusted-sender envelope, then the words.
    expect(plan.message).toContain("Sender (untrusted metadata):");
    expect(plan.message).toContain('"label": "Caller (+447700900123)"');
    expect(plan.message.endsWith("I would like to book an appointment.")).toBe(true);
    expect(d.touchVoiceSession).not.toHaveBeenCalled();
    expect(d.stampCallTurn).not.toHaveBeenCalled();
  });

  it("holds the operator's own number in a separate holding chat targeting main until PIN confirmation", async () => {
    const d = deps({ readOwnerPin: vi.fn(async () => "482910") });
    const plan = await resolveTelephonyTurn({
      line,
      body: vapiBody({ call: { id: "vapi-2", type: "inboundPhoneCall", customer: { number: "+44 7400 123456" } } }),
      deps: d,
    });
    expect(plan.kind === "turn" && plan.sessionKey).toBe("agent:main:voice:vapi-2");
    expect(d.startVoiceSession).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "agent:main:voice:vapi-2",
        metadata: expect.objectContaining({ ownerNumber: true, holdingTargetSessionKey: "agent:main:main" }),
      }),
    );
  });

  it("refuses a phone call into a chat that already has a live call, rather than merging", async () => {
    const boundLine: PhoneLineRecord = {
      ...line,
      bindings: [{ number: "+447400123999", chat: "main" }],
    };
    const d = deps({
      hasActiveVoiceCall: vi.fn(() => true),
      getVoiceSession: vi.fn((lookup: { sessionKey?: string; callId?: string }) =>
        lookup.sessionKey === "agent:main:main" ? session({ transport: "pipecat", callId: "browser-1" }) : undefined,
      ),
    });
    const plan = await resolveTelephonyTurn({
      line: boundLine,
      body: vapiBody({ call: { id: "vapi-3", customer: { number: "+447400123999" } } }),
      deps: d,
    });
    expect(plan).toMatchObject({ kind: "refused", status: 409, code: "telephony_chat_busy" });
    expect(plan.kind === "refused" && plan.message).toContain("transport pipecat");
    expect(d.startVoiceSession).not.toHaveBeenCalled();
    expect(d.appendSystemEntryInSessionLane).not.toHaveBeenCalled();
  });

  it("connects a prepared outbound call through its token, re-keying the chat's session to the provider's id", async () => {
    const prepared = session({
      callId: "ct_token",
      sessionKey: "agent:main:main",
      instanceId: "inst-prep",
      metadata: { lineId: "line_1", direction: "outbound", from: "+442079460000", provider: "vapi" },
    });
    const d = deps({
      getVoiceSession: vi.fn((lookup: { callId?: string }) => (lookup.callId === "ct_token" ? prepared : undefined)),
      rebindVoiceSessionCall: vi.fn((params) =>
        session({ ...prepared, callId: params.callId, metadata: { ...prepared.metadata, ...params.metadata } }),
      ),
    });
    const plan = await resolveTelephonyTurn({
      line,
      body: vapiBody({
        call: {
          id: "vapi-out-1",
          type: "outboundPhoneCall",
          customer: { number: "+447700900555" },
          phoneNumber: { number: "+442079460000" },
          metadata: { callToken: "ct_token" },
          monitor: { controlUrl: "https://c.vapi.ai/vapi-out-1/control" },
        },
        messages: [{ role: "system", content: "sys" }],
      }),
      deps: d,
    });
    expect(d.rebindVoiceSessionCall).toHaveBeenCalledWith({
      sessionKey: "agent:main:main",
      callId: "vapi-out-1",
      metadata: {
        direction: "outbound",
        from: "+442079460000",
        to: "+447700900555",
        controlUrl: "https://c.vapi.ai/vapi-out-1/control",
      },
    });
    expect(d.bindCallProviderId).toHaveBeenCalledWith({
      callToken: "ct_token",
      providerCallId: "vapi-out-1",
      from: "+442079460000",
      to: "+447700900555",
      now: 1_000,
    });
    expect(d.startVoiceSession).not.toHaveBeenCalled();
    expect(d.appendSystemEntryInSessionLane).toHaveBeenCalledTimes(1);
    expect(plan).toMatchObject({ kind: "turn", sessionKey: "agent:main:main", firstTurn: true, greeting: true });
    // Nobody has spoken, so the greeting turn carries the instruction and no sender.
    expect(plan.kind === "turn" && plan.message).toBe(TELEPHONY_GREETING_TEXT);
    expect(plan.kind === "turn" && plan.senderLabel).toBeUndefined();
  });

  it("routes the operator's number to a holding chat unconfirmed, a stranger as non-owner, and a prepared call unconfirmed", async () => {
    // D-1213: caller ID alone no longer grants owner authority. An inbound call
    // from an operator number waits in a holding chat (no view of main) with
    // ownerNumber: true and senderIsOwner: false until the phone PIN is said.
    const operatorDeps = deps({ readOwnerPin: vi.fn(async () => "482910") });
    const operator = await resolveTelephonyTurn({
      line,
      body: vapiBody({ call: { id: "vapi-op", type: "inboundPhoneCall", customer: { number: "+447400123456" } } }),
      deps: operatorDeps,
    });
    expect(operator).toMatchObject({ kind: "turn", sessionKey: "agent:main:voice:vapi-op", senderIsOwner: false });
    expect(operator.kind === "turn" && operator.session.metadata?.ownerAuthority).toBeUndefined();
    expect(operator.kind === "turn" && operator.session.metadata?.ownerNumber).toBe(true);
    expect(operator.kind === "turn" && operator.session.metadata?.holdingTargetSessionKey).toBe("agent:main:main");
    const started = vi.mocked(operatorDeps.appendSystemEntryInSessionLane).mock.calls[0]?.[0] as { text: string };
    expect(started.text).toContain("holding chat");
    expect(started.text).toContain("[pin]");

    const stranger = await resolveTelephonyTurn({
      line,
      body: vapiBody({ call: { id: "vapi-str", type: "inboundPhoneCall", customer: { number: "+447700900999" } } }),
      deps: deps({ readOwnerPin: vi.fn(async () => "482910") }),
    });
    expect(stranger).toMatchObject({ kind: "turn", sessionKey: "agent:main:voice:vapi-str", senderIsOwner: false });
    expect(stranger.kind === "turn" && stranger.session.metadata?.ownerAuthority).toBeUndefined();

    // Prepared from the owner's chat: outbound calls also start unconfirmed
    // (ownerNumber: true, no ownerAuthority) until the phone PIN is said.
    const prepared = session({
      callId: "ct_owner",
      sessionKey: "agent:main:main",
      metadata: { lineId: "line_1", direction: "outbound", provider: "vapi", ownerNumber: true },
    });
    const outboundDeps = deps({
      getVoiceSession: vi.fn((lookup: { callId?: string }) => (lookup.callId === "ct_owner" ? prepared : undefined)),
      rebindVoiceSessionCall: vi.fn((params) =>
        session({ ...prepared, callId: params.callId, metadata: { ...prepared.metadata, ...params.metadata } }),
      ),
      readOwnerPin: vi.fn(async () => "482910"),
    });
    const outbound = await resolveTelephonyTurn({
      line,
      body: vapiBody({
        call: {
          id: "vapi-out-owner",
          type: "outboundPhoneCall",
          customer: { number: "+447700900555" },
          metadata: { callToken: "ct_owner" },
        },
        messages: [{ role: "system", content: "sys" }],
      }),
      deps: outboundDeps,
    });
    expect(outbound).toMatchObject({
      kind: "turn",
      sessionKey: "agent:main:main",
      greeting: true,
      senderIsOwner: false,
    });
  });

  it("gives a caller one chat per number that a second call continues, and says so in the plan", async () => {
    // Operator ruling, 2026-09-04: the channels' stable chat per sender (#437),
    // for callers. The fixture line is per-call; this one takes the default.
    const perCaller: PhoneLineRecord = { ...line, callerChats: undefined };
    const first = await resolveTelephonyTurn({
      line: perCaller,
      body: vapiBody({ call: { id: "vapi-c1", type: "inboundPhoneCall", customer: { number: "+447400123999" } } }),
      deps: deps(),
    });
    const second = await resolveTelephonyTurn({
      line: perCaller,
      body: vapiBody({ call: { id: "vapi-c2", type: "inboundPhoneCall", customer: { number: "+44 7400 123 999" } } }),
      deps: deps(),
    });
    const other = await resolveTelephonyTurn({
      line: perCaller,
      body: vapiBody({ call: { id: "vapi-c3", type: "inboundPhoneCall", customer: { number: "+447400123998" } } }),
      deps: deps(),
    });
    expect(first).toMatchObject({
      kind: "turn",
      sessionKey: "agent:main:telephony:line_1:direct:+447400123999",
      route: "per-caller",
      senderIsOwner: false,
    });
    expect(second.kind === "turn" && second.sessionKey).toBe("agent:main:telephony:line_1:direct:+447400123999");
    expect(other.kind === "turn" && other.sessionKey).toBe("agent:main:telephony:line_1:direct:+447400123998");

    // A withheld number, and a per-call line, get a chat of the call's own.
    const withheld = await resolveTelephonyTurn({
      line: perCaller,
      body: vapiBody({ call: { id: "vapi-c4", type: "inboundPhoneCall" } }),
      deps: deps(),
    });
    expect(withheld).toMatchObject({ kind: "turn", sessionKey: "agent:main:voice:vapi-c4", route: "per-call" });
    const policy = await resolveTelephonyTurn({
      line,
      body: vapiBody({ call: { id: "vapi-c5", type: "inboundPhoneCall", customer: { number: "+447400123999" } } }),
      deps: deps(),
    });
    expect(policy).toMatchObject({ kind: "turn", sessionKey: "agent:main:voice:vapi-c5", route: "per-call" });
  });

  it("honours a binding before the policy: to main, to a named chat, or to per-call, without granting authority", async () => {
    const bound: PhoneLineRecord = {
      ...line,
      callerChats: undefined,
      bindings: [
        { number: "+447400123999", chat: "main" },
        { number: "+447400123998", chat: "agent:main:aa:project-x" },
        { number: "+447400123997", chat: "per-call" },
      ],
    };
    const toMain = await resolveTelephonyTurn({
      line: bound,
      body: vapiBody({ call: { id: "vapi-b1", type: "inboundPhoneCall", customer: { number: "+447400123999" } } }),
      deps: deps(),
    });
    expect(toMain).toMatchObject({ kind: "turn", sessionKey: "agent:main:main", route: "bound", senderIsOwner: false });
    const named = await resolveTelephonyTurn({
      line: bound,
      body: vapiBody({ call: { id: "vapi-b2", type: "inboundPhoneCall", customer: { number: "+447400123998" } } }),
      deps: deps(),
    });
    expect(named).toMatchObject({ kind: "turn", sessionKey: "agent:main:aa:project-x", route: "bound" });
    const optedOut = await resolveTelephonyTurn({
      line: bound,
      body: vapiBody({ call: { id: "vapi-b3", type: "inboundPhoneCall", customer: { number: "+447400123997" } } }),
      deps: deps(),
    });
    expect(optedOut).toMatchObject({ kind: "turn", sessionKey: "agent:main:voice:vapi-b3", route: "bound" });
    // The operator's number waits in a holding chat until the PIN is confirmed (D-1213).
    const operator = await resolveTelephonyTurn({
      line: bound,
      body: vapiBody({ call: { id: "vapi-b4", type: "inboundPhoneCall", customer: { number: "+447400123456" } } }),
      deps: deps({ readOwnerPin: vi.fn(async () => "482910") }),
    });
    expect(operator).toMatchObject({
      kind: "turn",
      sessionKey: "agent:main:voice:vapi-b4",
      route: "operator",
      senderIsOwner: false,
    });
  });

  it("refuses a token or a call id that belongs to another line", async () => {
    const other = session({ metadata: { lineId: "line_other", direction: "inbound", provider: "vapi" } });
    const byToken = deps({
      getVoiceSession: vi.fn((l: { callId?: string }) => (l.callId === "ct_x" ? other : undefined)),
    });
    expect(
      await resolveTelephonyTurn({
        line,
        body: vapiBody({ call: { id: "new", metadata: { callToken: "ct_x" } } }),
        deps: byToken,
      }),
    ).toMatchObject({ kind: "refused", status: 409, code: "telephony_token_on_other_line" });
    const byCall = deps({ getVoiceSession: vi.fn(() => other) });
    expect(await resolveTelephonyTurn({ line, body: vapiBody(), deps: byCall })).toMatchObject({
      kind: "refused",
      status: 409,
      code: "telephony_call_on_other_line",
    });
  });
});

describe("resolveTelephonyTurn: every later turn", () => {
  it("touches the session, stamps the call, re-arms the lease and runs only the newest utterance", async () => {
    const live = session({});
    const d = deps({ getVoiceSession: vi.fn(() => live), touchVoiceSession: vi.fn(() => live) });
    const plan = await resolveTelephonyTurn({
      line,
      body: vapiBody({
        messages: [
          { role: "system", content: "sys" },
          { role: "user", content: "first thing" },
          { role: "assistant", content: "sure" },
          { role: "user", content: "second thing" },
        ],
      }),
      deps: d,
    });
    expect(d.touchVoiceSession).toHaveBeenCalledWith("agent:main:voice:vapi-1");
    expect(d.stampCallTurn).toHaveBeenCalledWith("vapi-1", 1_000);
    expect(d.armVoiceSessionPreparationLease).toHaveBeenCalledWith(live, 180_000);
    expect(d.startVoiceSession).not.toHaveBeenCalled();
    expect(d.insertCall).not.toHaveBeenCalled();
    expect(d.appendSystemEntryInSessionLane).not.toHaveBeenCalled();
    expect(plan).toMatchObject({ kind: "turn", firstTurn: false, greeting: false, words: "second thing" });
    expect(plan.kind === "turn" && plan.message.endsWith("second thing")).toBe(true);
  });

  it("notes a caller's words as person activity, and nothing on a greeting turn", async () => {
    const { listenToPersonActivity } = await import("../../test-helpers/person-activity.js");
    let heard = 0;
    const release = listenToPersonActivity(() => {
      heard++;
    });
    try {
      const live = session({});
      const d = deps({ getVoiceSession: vi.fn(() => live), touchVoiceSession: vi.fn(() => live) });
      await resolveTelephonyTurn({ line, body: vapiBody({ messages: [{ role: "system", content: "sys" }] }), deps: d });
      expect(heard).toBe(0);
      await resolveTelephonyTurn({
        line,
        body: vapiBody({ messages: [{ role: "user", content: "hello?" }] }),
        deps: d,
      });
      expect(heard).toBe(1);
    } finally {
      release();
    }
  });

  it("keeps a control URL the provider reports later", async () => {
    const live = session({ metadata: { lineId: "line_1", direction: "inbound", provider: "vapi" } });
    const d = deps({
      getVoiceSession: vi.fn(() => live),
      touchVoiceSession: vi.fn(() => live),
      updateVoiceSessionMetadata: vi.fn(() => live),
    });
    await resolveTelephonyTurn({ line, body: vapiBody(), deps: d });
    expect(d.updateVoiceSessionMetadata).toHaveBeenCalledWith("agent:main:voice:vapi-1", {
      controlUrl: "https://c.vapi.ai/vapi-1/control",
    });
  });

  it("treats a request with no user message as a greeting turn, not a 400", async () => {
    const live = session({});
    const d = deps({ getVoiceSession: vi.fn(() => live), touchVoiceSession: vi.fn(() => live) });
    const plan = await resolveTelephonyTurn({
      line,
      body: vapiBody({ messages: [{ role: "system", content: "sys" }] }),
      deps: d,
    });
    expect(plan).toMatchObject({ kind: "turn", greeting: true, message: TELEPHONY_GREETING_TEXT });
    expect(plan.kind === "turn" && plan.words).toBeUndefined();
  });

  it("writes the interruption entry for the shape mai captured: 38 spoken characters, 10 heard", async () => {
    const said = "I can book that for you, one moment ok"; // 38 characters, as recorded after the stream dropped
    expect(said).toHaveLength(38);
    const live = session({
      metadata: { lineId: "line_1", direction: "inbound", provider: "vapi", [LAST_REPLY_METADATA_KEY]: said },
    });
    const d = deps({ getVoiceSession: vi.fn(() => live), touchVoiceSession: vi.fn(() => live) });
    const plan = await resolveTelephonyTurn({
      line,
      body: vapiBody({
        messages: [
          { role: "user", content: "book me in" },
          { role: "assistant", content: said.slice(0, 10) },
          { role: "user", content: "wait, tomorrow instead" },
        ],
      }),
      deps: d,
    });
    expect(plan).toMatchObject({ kind: "turn", bargeIn: true });
    expect(d.appendSystemEntryInSessionLane).toHaveBeenCalledWith(
      expect.objectContaining({
        rollupKey: "voice:interrupted",
        text: `Caller interrupted the assistant while it was saying: "${said.slice(0, 10)}"`,
      }),
    );
  });

  it("writes the voice interruption entry when the provider heard less than we said", async () => {
    const live = session({
      metadata: {
        lineId: "line_1",
        direction: "inbound",
        provider: "vapi",
        [LAST_REPLY_METADATA_KEY]: "One moment please, let me check that for you.",
      },
    });
    const d = deps({ getVoiceSession: vi.fn(() => live), touchVoiceSession: vi.fn(() => live) });
    const plan = await resolveTelephonyTurn({
      line,
      body: vapiBody({
        messages: [
          { role: "user", content: "can you check my booking" },
          { role: "assistant", content: "One moment please," },
          { role: "user", content: "actually, cancel it" },
        ],
      }),
      deps: d,
    });
    expect(plan).toMatchObject({ kind: "turn", bargeIn: true });
    expect(d.appendSystemEntryInSessionLane).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "agent:main:voice:vapi-1",
        type: "system-notice",
        rollupKey: "voice:interrupted",
        text: 'Caller interrupted the assistant while it was saying: "One moment please,"',
        data: expect.objectContaining({ source: "voice", event: "interrupted", callId: "vapi-1" }),
      }),
    );

    // Heard in full: no entry.
    const heard = deps({ getVoiceSession: vi.fn(() => live), touchVoiceSession: vi.fn(() => live) });
    const full = await resolveTelephonyTurn({
      line,
      body: vapiBody({
        messages: [
          { role: "assistant", content: "One moment please, let me check that for you." },
          { role: "user", content: "thanks" },
        ],
      }),
      deps: heard,
    });
    expect(full).toMatchObject({ kind: "turn", bargeIn: false });
    expect(heard.appendSystemEntryInSessionLane).not.toHaveBeenCalled();
  });
});

describe("recordTelephonyReply", () => {
  it("keeps the last reply on the live session for the next turn's barge-in check", () => {
    const sessionKey = `agent:main:voice:reply-${Math.random().toString(36).slice(2, 8)}`;
    startVoiceSession({ sessionKey, callId: "reply-call", transport: "telephony" });
    try {
      recordTelephonyReply(sessionKey, "Certainly, one moment.");
      expect(getVoiceSession({ sessionKey })?.metadata?.[LAST_REPLY_METADATA_KEY]).toBe("Certainly, one moment.");
    } finally {
      endVoiceSession({ sessionKey });
    }
  });
});
