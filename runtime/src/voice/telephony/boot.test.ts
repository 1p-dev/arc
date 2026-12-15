import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VoiceSessionRecord } from "../sessions.js";
import { rehydrateTelephonyCalls, type TelephonyBootDeps } from "./boot.js";
import {
  closePhoneLinesStore,
  findOpenCall,
  insertCall,
  insertPhoneLine,
  listOpenCalls,
  setPhoneLinesDbPathForTests,
} from "./line-store.js";

const NOW = 10_000_000;

describe("rehydrateTelephonyCalls", () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "telephony-boot-"));
    setPhoneLinesDbPathForTests(join(directory, "phone-lines.db"));
    insertPhoneLine({
      lineId: "line_1",
      agentId: "support",
      provider: "vapi",
      mode: "brain",
      numbers: [],
      operatorNumbers: [],
      apiKeyId: "ak",
      keyPrefix: "ek_",
      legacyPlaintextSecret: false,
      createdAt: 1,
      updatedAt: 1,
    });
  });

  afterEach(() => {
    closePhoneLinesStore();
    setPhoneLinesDbPathForTests(null);
    rmSync(directory, { recursive: true, force: true });
  });

  function deps(overrides: Partial<TelephonyBootDeps> = {}): TelephonyBootDeps {
    return {
      now: () => NOW,
      listOpenCalls,
      getPhoneLine: vi.fn((lineId: string) => (lineId === "line_1" ? listOpenCallsLine : undefined)),
      getVoiceSession: vi.fn(() => undefined),
      startVoiceSession: vi.fn((input) => ({ ...input, instanceId: "inst" }) as VoiceSessionRecord),
      armVoiceSessionPreparationLease: vi.fn(),
      recordVoiceCallEnded: vi.fn(),
      endCallRecord: vi.fn((locator, outcome, now) => realEnd(locator, outcome, now)),
      updateCallSessionKey: vi.fn(() => true),
      ...overrides,
    };
  }
  const listOpenCallsLine = {
    lineId: "line_1",
    agentId: "support",
    provider: "vapi",
    mode: "brain" as const,
    numbers: [],
    operatorNumbers: [],
    apiKeyId: "ak",
    keyPrefix: "ek_",
    legacyPlaintextSecret: false,
    createdAt: 1,
    updatedAt: 1,
  };
  async function realEndImport() {
    return (await import("./line-store.js")).endCallRecord;
  }
  let realEnd: Awaited<ReturnType<typeof realEndImport>>;
  beforeEach(async () => {
    realEnd = await realEndImport();
  });

  it("brings a recent connected call back into the registry with what is left of its lease", () => {
    insertCall({
      id: "call_recent",
      providerCallId: "vapi-recent",
      lineId: "line_1",
      sessionKey: "agent:support:voice:vapi-recent",
      transport: "telephony",
      direction: "inbound",
      from: "+1",
      to: "+2",
      startedAt: NOW - 120_000,
      lastTurnAt: NOW - 60_000,
    });
    const d = deps();
    const result = rehydrateTelephonyCalls(d);
    expect(result).toEqual({ rehydrated: ["vapi-recent"], ended: [] });
    expect(d.startVoiceSession).toHaveBeenCalledWith({
      agentId: "support",
      sessionKey: "agent:support:voice:vapi-recent",
      callId: "vapi-recent",
      transport: "telephony",
      metadata: { lineId: "line_1", direction: "inbound", from: "+1", to: "+2", provider: "vapi" },
    });
    expect(d.armVoiceSessionPreparationLease).toHaveBeenCalledWith(
      expect.objectContaining({ callId: "vapi-recent" }),
      120_000,
    );
    expect(findOpenCall({ providerCallId: "vapi-recent" })).toBeDefined();
  });

  it("ends a stale call through the normal exit and closes a never-connected preparation quietly", () => {
    insertCall({
      id: "call_stale",
      providerCallId: "vapi-stale",
      lineId: "line_1",
      sessionKey: "agent:support:voice:vapi-stale",
      transport: "telephony",
      direction: "inbound",
      startedAt: NOW - 900_000,
      lastTurnAt: NOW - 600_000,
    });
    insertCall({
      id: "call_prep",
      callToken: "ct_old",
      lineId: "line_1",
      sessionKey: "agent:support:main",
      transport: "telephony",
      direction: "outbound",
      startedAt: NOW - 60_000,
      lastTurnAt: NOW - 60_000,
    });
    const d = deps();
    const result = rehydrateTelephonyCalls(d);
    expect(result).toEqual({ rehydrated: [], ended: ["vapi-stale", "ct_old"] });
    expect(d.startVoiceSession).not.toHaveBeenCalled();
    expect(d.recordVoiceCallEnded).toHaveBeenCalledTimes(1);
    expect(d.recordVoiceCallEnded).toHaveBeenCalledWith(
      expect.objectContaining({
        callId: "vapi-stale",
        sessionKey: "agent:support:voice:vapi-stale",
        transport: "telephony",
        metadata: expect.objectContaining({ lineId: "line_1", provider: "vapi" }),
      }),
      { outcome: "stale-at-boot" },
    );
    expect(listOpenCalls()).toEqual([]);
  });

  it("does not double-register a call the registry already holds", () => {
    insertCall({
      id: "call_live",
      providerCallId: "vapi-live",
      lineId: "line_1",
      sessionKey: "agent:support:voice:vapi-live",
      transport: "telephony",
      direction: "inbound",
      startedAt: NOW - 1_000,
      lastTurnAt: NOW - 1_000,
    });
    const d = deps({ getVoiceSession: vi.fn(() => ({ callId: "vapi-live" }) as VoiceSessionRecord) });
    expect(rehydrateTelephonyCalls(d)).toEqual({ rehydrated: [], ended: [] });
    expect(d.startVoiceSession).not.toHaveBeenCalled();
    expect(findOpenCall({ providerCallId: "vapi-live" })).toBeDefined();
  });
});
