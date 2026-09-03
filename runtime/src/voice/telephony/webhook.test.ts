import { describe, expect, it } from "vitest";
import type { PhoneLineRecord } from "./line-store.js";
import { describePhoneLineWebhookBody, presentsPhoneLineWebhookSecret, readPhoneLineWebhookEvent } from "./webhook.js";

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
