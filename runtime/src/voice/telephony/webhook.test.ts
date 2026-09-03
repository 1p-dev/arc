import { describe, expect, it, vi } from "vitest";
import type { VoiceSessionRecord } from "../sessions.js";
import type { PhoneLineRecord } from "./line-store.js";
import {
  describePhoneLineWebhookBody,
  handlePhoneLineWebhook,
  presentsPhoneLineWebhookSecret,
  readEndOfCallEvent,
  readPhoneLineWebhookEvent,
} from "./webhook.js";

const line: PhoneLineRecord = {
  lineId: "line_1",
  agentId: "main",
  provider: "vapi",
  mode: "brain",
  numbers: [],
  operatorNumbers: [],
  apiKeyId: "ak_1",
  keyPrefix: "ek_",
  webhookSecret: "shh",
  createdAt: 1,
  updatedAt: 1,
};

function args(webhook: Record<string, unknown>) {
  return { reason: "webhook_received", trigger: { kind: "webhook", name: "line_1" }, payload: { webhook } };
}

describe("phone line webhook events", () => {
  it("reads the ingress payload into one event, headers lowercased, parsed body preferred", () => {
    const event = readPhoneLineWebhookEvent(
      "line_1",
      args({
        headers: { "X-Vapi-Secret": "shh", "Content-Type": "application/json" },
        bodyRaw: '{"message":{"type":"end-of-call-report"}}',
        bodyParsed: { message: { type: "end-of-call-report" } },
        sourceIp: "10.0.0.1",
        receivedAt: "2026-09-03T12:00:00.000Z",
      }),
    );
    expect(event).toEqual({
      lineId: "line_1",
      headers: { "x-vapi-secret": "shh", "content-type": "application/json" },
      body: { message: { type: "end-of-call-report" } },
      sourceIp: "10.0.0.1",
      receivedAt: "2026-09-03T12:00:00.000Z",
    });
    expect(describePhoneLineWebhookBody(event.body)).toBe("keys=message");
    expect(describePhoneLineWebhookBody("text")).toBe("type=string");
  });

  it("recognises the secret in any header, or as a bearer, and nothing when the line has none", () => {
    const withSecret = readPhoneLineWebhookEvent("line_1", args({ headers: { "x-vapi-secret": "shh" } }));
    const bearer = readPhoneLineWebhookEvent("line_1", args({ headers: { authorization: "Bearer shh" } }));
    const wrong = readPhoneLineWebhookEvent("line_1", args({ headers: { "x-vapi-secret": "nope" } }));
    expect(presentsPhoneLineWebhookSecret(line, withSecret)).toBe(true);
    expect(presentsPhoneLineWebhookSecret(line, bearer)).toBe(true);
    expect(presentsPhoneLineWebhookSecret(line, wrong)).toBe(false);
    expect(presentsPhoneLineWebhookSecret({ ...line, webhookSecret: undefined }, withSecret)).toBe(false);
  });
});

describe("readEndOfCallEvent", () => {
  it("reads Vapi's end-of-call report and an ended status update, and nothing from mid-call events", () => {
    expect(
      readEndOfCallEvent({
        message: { type: "end-of-call-report", endedReason: "customer-ended-call", call: { id: "vapi-1" } },
      }),
    ).toEqual({ callId: "vapi-1", kind: "end-of-call-report", reason: "customer-ended-call" });
    expect(readEndOfCallEvent({ message: { type: "status-update", status: "ended", call: { id: "vapi-2" } } })).toEqual(
      {
        callId: "vapi-2",
        kind: "status:ended",
      },
    );
    expect(readEndOfCallEvent({ event: "call.ended", callId: "c-3" })).toEqual({ callId: "c-3", kind: "call.ended" });
    expect(readEndOfCallEvent({ message: { type: "transcript", call: { id: "vapi-1" } } })).toBeUndefined();
    expect(
      readEndOfCallEvent({ message: { type: "status-update", status: "in-progress", call: { id: "vapi-1" } } }),
    ).toBeUndefined();
    expect(readEndOfCallEvent({ message: { type: "end-of-call-report" } })).toBeUndefined();
  });
});

describe("handlePhoneLineWebhook", () => {
  const live: VoiceSessionRecord = {
    agentId: "main",
    callId: "vapi-1",
    instanceId: "inst",
    sessionKey: "agent:main:voice:vapi-1",
    transport: "telephony",
    startedAt: "",
    updatedAt: "",
    metadata: { lineId: "line_1", direction: "inbound", provider: "vapi" },
  };
  const endReport = (callId: string, headers: Record<string, string> = {}) =>
    args({ headers, bodyParsed: { message: { type: "end-of-call-report", call: { id: callId } } } });

  it("ends the live call the event names, without asking the provider", async () => {
    const endTelephonyCall = vi.fn(async () => ({ ended: true }));
    const result = await handlePhoneLineWebhook({
      line,
      lineId: "line_1",
      args: endReport("vapi-1"),
      deps: { getVoiceSession: vi.fn(() => live), endTelephonyCall },
    });
    expect(result).toEqual({ handled: "ended" });
    expect(endTelephonyCall).toHaveBeenCalledWith({ session: live, reason: "webhook", askProvider: false });
  });

  it("ignores events that are not an end, and refuses an end for a call this line does not hold", async () => {
    const endTelephonyCall = vi.fn(async () => ({ ended: true }));
    const deps = { getVoiceSession: vi.fn(() => undefined), endTelephonyCall };
    expect(
      await handlePhoneLineWebhook({
        line,
        lineId: "line_1",
        args: args({ headers: {}, bodyParsed: { message: { type: "transcript" } } }),
        deps,
      }),
    ).toEqual({ handled: "ignored" });
    expect(await handlePhoneLineWebhook({ line, lineId: "line_1", args: endReport("vapi-9"), deps })).toEqual({
      handled: "refused",
    });
    expect(
      await handlePhoneLineWebhook({
        line,
        lineId: "line_1",
        args: endReport("vapi-9", { "x-vapi-secret": "shh" }),
        deps,
      }),
    ).toEqual({
      handled: "ignored",
    });
    const otherLine = {
      ...live,
      metadata: { lineId: "line_other", direction: "inbound", provider: "vapi" },
    } as VoiceSessionRecord;
    expect(
      await handlePhoneLineWebhook({
        line,
        lineId: "line_1",
        args: endReport("vapi-1"),
        deps: { ...deps, getVoiceSession: vi.fn(() => otherLine) },
      }),
    ).toEqual({ handled: "refused" });
    expect(endTelephonyCall).not.toHaveBeenCalled();
    expect(
      await handlePhoneLineWebhook({ line: undefined, lineId: "line_gone", args: endReport("vapi-1"), deps }),
    ).toEqual({ handled: "unknown-line" });
  });
});
