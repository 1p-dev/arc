import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../gateway/system-entry.js", () => ({
  appendSystemEntryInSessionLane: vi.fn(async () => ({ ok: true, messageId: "m" })),
}));

import {
  endVoiceSession,
  getVoiceSession,
  recordVoiceCallEnded,
  startVoiceSession,
  type VoiceSessionRecord,
} from "../sessions.js";
import {
  endTelephonyCall,
  hangupGraceMs,
  installTelephonyExits,
  scheduleTelephonyHangup,
  type TelephonyExitDeps,
} from "./exit.js";
import {
  closePhoneLinesStore,
  findOpenCall,
  insertCall,
  type PhoneLineRecord,
  setPhoneLinesDbPathForTests,
} from "./line-store.js";

const line: PhoneLineRecord = {
  lineId: "line_1",
  agentId: "main",
  provider: "vapi",
  mode: "brain",
  numbers: [],
  operatorNumbers: [],
  control: { url: "{{controlUrl}}", actions: { end: { type: "end-call" } } },
  apiKeyId: "ak",
  keyPrefix: "ek_",
  legacyPlaintextSecret: false,
  createdAt: 1,
  updatedAt: 1,
};

function session(overrides: Partial<VoiceSessionRecord> = {}): VoiceSessionRecord {
  return {
    agentId: "main",
    callId: "vapi-1",
    instanceId: "inst-1",
    sessionKey: "agent:main:voice:vapi-1",
    transport: "telephony",
    startedAt: "",
    updatedAt: "",
    metadata: { lineId: "line_1", direction: "inbound", provider: "vapi", controlUrl: "https://c/vapi-1/control" },
    ...overrides,
  };
}

function deps(overrides: Partial<TelephonyExitDeps> = {}): TelephonyExitDeps {
  return {
    getPhoneLine: vi.fn(() => line),
    runPhoneLineControl: vi.fn(async () => ({ ok: true as const, status: 200, response: "" })),
    endVoiceSession: vi.fn((lookup) => session({ callId: lookup.callId ?? "vapi-1" })),
    recordVoiceCallEnded: vi.fn(),
    endCallRecord: vi.fn(() => true),
    // The call stays registered while the provider is asked; a registry that
    // answers nothing would read as "ended elsewhere" and stop the protocol.
    getVoiceSession: vi.fn(() => session()),
    ...overrides,
  };
}

describe("endTelephonyCall", () => {
  it("asks the provider to end through the recipe, ends the registry row, writes the marker and closes the call", async () => {
    const d = deps();
    const result = await endTelephonyCall({ session: session(), reason: "hangup", askProvider: true, deps: d });
    // Recipe headers are resolved from the vault at use time; this recipe has none, so they resolve to none.
    expect(d.runPhoneLineControl).toHaveBeenCalledWith({
      recipe: { ...line.control, headers: {} },
      action: "end",
      vars: { callId: "vapi-1", controlUrl: "https://c/vapi-1/control" },
    });
    expect(d.endVoiceSession).toHaveBeenCalledWith({
      sessionKey: "agent:main:voice:vapi-1",
      callId: "vapi-1",
      instanceId: "inst-1",
    });
    expect(d.endCallRecord).toHaveBeenCalledWith({ providerCallId: "vapi-1" }, "agent-hung-up");
    expect(d.recordVoiceCallEnded).toHaveBeenCalledWith(expect.objectContaining({ callId: "vapi-1" }), {
      outcome: "agent-hung-up",
    });
    expect(result).toEqual({ ended: true, provider: { ok: true, status: 200, response: "" }, providerEnd: "accepted" });
  });

  it("does not ask the provider on a webhook exit, and still ends and closes", async () => {
    const d = deps();
    const result = await endTelephonyCall({ session: session(), reason: "webhook", deps: d });
    expect(d.runPhoneLineControl).not.toHaveBeenCalled();
    expect(d.endCallRecord).toHaveBeenCalledWith({ providerCallId: "vapi-1" }, "provider-ended");
    // No reason came with the event, so the outcome is the provider's own end, not a guess at the caller.
    expect(d.recordVoiceCallEnded).toHaveBeenCalledWith(expect.anything(), { outcome: "provider-ended" });
    expect(result).toEqual({ ended: true });
  });

  it("closes the row by token when the provider id was never bound, and reports a call already gone", async () => {
    const d = deps({
      endVoiceSession: vi.fn(() => undefined),
      endCallRecord: vi.fn((locator) => "callToken" in locator),
    });
    const result = await endTelephonyCall({ session: session({ callId: "ct_1" }), reason: "unanswered", deps: d });
    expect(d.endCallRecord).toHaveBeenNthCalledWith(1, { providerCallId: "ct_1" }, "unanswered");
    expect(d.endCallRecord).toHaveBeenNthCalledWith(2, { callToken: "ct_1" }, "unanswered");
    expect(d.recordVoiceCallEnded).not.toHaveBeenCalled();
    expect(result).toEqual({ ended: false });
  });

  it("carries on when the provider refuses, and when the line has no recipe", async () => {
    const refused = deps({
      runPhoneLineControl: vi.fn(async () => ({ ok: false as const, error: "nope", status: 500 })),
    });
    expect(
      await endTelephonyCall({
        session: session(),
        reason: "operator",
        askProvider: true,
        deps: refused,
        providerEndWaitMs: 5,
      }),
    ).toEqual({
      ended: true,
      provider: { ok: false, error: "nope", status: 500 },
      providerEnd: "refused",
    });
    // end, then the one retry; this recipe has no say-and-end, so no terminator.
    expect(refused.runPhoneLineControl).toHaveBeenCalledTimes(2);
    const bare = deps({ getPhoneLine: vi.fn(() => ({ ...line, control: undefined })) });
    expect(await endTelephonyCall({ session: session(), reason: "operator", askProvider: true, deps: bare })).toEqual({
      ended: true,
    });
    expect(bare.runPhoneLineControl).not.toHaveBeenCalled();
  });
});

describe("hang-up grace", () => {
  it("scales with what was spoken and is capped", () => {
    expect(hangupGraceMs(0)).toBe(800);
    expect(hangupGraceMs(13)).toBe(800 + 13 * 60);
    expect(hangupGraceMs(10_000)).toBe(15_000);
  });

  it("ends the call after the grace, asking the provider", async () => {
    const d = deps();
    scheduleTelephonyHangup({ session: session(), spokenChars: 13, deps: d, graceMs: 5 });
    expect(d.endVoiceSession).not.toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(d.runPhoneLineControl).toHaveBeenCalledWith(expect.objectContaining({ action: "end" }));
    expect(d.endCallRecord).toHaveBeenCalledWith({ providerCallId: "vapi-1" }, "agent-hung-up");
  });
});

describe("installTelephonyExits", () => {
  let directory: string;
  let uninstall: (() => void) | undefined;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "telephony-exits-"));
    setPhoneLinesDbPathForTests(join(directory, "phone-lines.db"));
  });

  afterEach(() => {
    uninstall?.();
    closePhoneLinesStore();
    setPhoneLinesDbPathForTests(null);
    rmSync(directory, { recursive: true, force: true });
  });

  it("closes the durable row when the lease (or any exit) ends a telephone call without closing it", () => {
    uninstall = installTelephonyExits();
    const callId = `vapi-lease-${Math.random().toString(36).slice(2, 8)}`;
    const sessionKey = `agent:main:voice:${callId}`;
    insertCall({
      id: "call_a",
      providerCallId: callId,
      lineId: "line_1",
      sessionKey,
      transport: "telephony",
      direction: "inbound",
      startedAt: 1,
      lastTurnAt: 1,
    });
    insertCall({
      id: "call_b",
      callToken: "ct_never",
      lineId: "line_1",
      sessionKey: "agent:main:main",
      transport: "telephony",
      direction: "outbound",
      startedAt: 1,
      lastTurnAt: 1,
    });
    const live = startVoiceSession({
      sessionKey,
      callId,
      transport: "telephony",
      metadata: { lineId: "line_1", direction: "inbound", provider: "vapi" },
    });
    const prepared = startVoiceSession({
      sessionKey: "agent:main:main",
      callId: "ct_never",
      transport: "telephony",
      metadata: { lineId: "line_1", direction: "outbound", provider: "vapi" },
    });

    // What the lease does: end the registry row, then record the ended marker.
    recordVoiceCallEnded(endVoiceSession({ sessionKey }) ?? live);
    expect(findOpenCall({ providerCallId: callId })).toBeUndefined();

    recordVoiceCallEnded(endVoiceSession({ sessionKey: "agent:main:main" }) ?? prepared);
    expect(findOpenCall({ callToken: "ct_never" })).toBeUndefined();
    expect(getVoiceSession({ callId })).toBeUndefined();
  });

  it("leaves browser calls and already-closed rows alone", () => {
    uninstall = installTelephonyExits();
    insertCall({
      id: "call_c",
      providerCallId: "browser-x",
      lineId: "line_1",
      sessionKey: "agent:main:chat:x",
      transport: "telephony",
      direction: "inbound",
      startedAt: 1,
      lastTurnAt: 1,
    });
    const browser = startVoiceSession({
      sessionKey: "agent:main:chat:browser-only",
      callId: "browser-x",
      transport: "pipecat",
    });
    recordVoiceCallEnded(endVoiceSession({ sessionKey: browser.sessionKey }) ?? browser);
    // Same id, but a pipecat session: the telephony row is not the browser's to close.
    expect(findOpenCall({ providerCallId: "browser-x" })).toBeDefined();
  });
});
