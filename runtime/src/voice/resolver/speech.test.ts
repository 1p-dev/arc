/**
 * Who speaks a spoken reply (voice-routing plan, section 03): the request, then
 * the agent's own voice, then the Spoken replies list, after the gates. The
 * request's and the agent's choices are fixed and named on purpose; the list's
 * fail over, a row the operator allowed going on the "allowed" use. A provider
 * an agent names in its own reply is refused while its row waits for the
 * operator's OK; the same provider named by the operator (Talk) is not.
 */
import { describe, expect, it } from "vitest";
import type { KindOrder } from "../../agents/routing/kind-resolver.js";
import { resolveSpeaking, type SpeakingDeps, type SpeechOrder } from "./speech.js";

const order = (allowed: string[] = [], passedOver: KindOrder["passedOver"] = []): KindOrder => ({
  routable: allowed.map((key) => ({ row: { key, provider: key }, placed: true, decidedBy: "allowed" as const })),
  notRoutable: [],
  off: [],
  customised: allowed.length > 0,
  candidates: [],
  passedOver,
});

function deps(overrides: Partial<SpeakingDeps> & { allowed?: string[] } = {}): SpeakingDeps {
  const list: SpeechOrder = {
    order: order(overrides.allowed, [
      { row: { key: "openai", provider: "openai" }, drop: "provider_unavailable", detail: "not-connected" },
    ]),
    providers: [],
    candidates: ["microsoft", "elevenlabs"],
  };
  return {
    ownProvider: () => undefined,
    speechOrder: () => list,
    turnedOff: () => false,
    turnedOffMessage: (provider) => `${provider} is turned off for spoken replies.`,
    ...overrides,
  };
}

describe("who speaks a spoken reply", () => {
  it("takes the provider the request names, fixed and on purpose", () => {
    const route = resolveSpeaking({ fn: "spoken-reply", agentId: "main", named: "openai" }, deps());
    expect(route).toMatchObject({ providers: ["openai"], bound: { why: "named", provider: "openai" } });
    expect(route.answer.steps[0]).toMatchObject({
      provider: "openai",
      decidedBy: "request",
      fixed: true,
      candidates: [{ provider: "openai", access: "named" }],
    });
  });

  it("takes the agent's own voice over the list, fixed and on purpose: the operator's own choice", () => {
    const route = resolveSpeaking({ fn: "spoken-reply", agentId: "main" }, deps({ ownProvider: () => "elevenlabs" }));
    expect(route).toMatchObject({ providers: ["elevenlabs"], bound: { why: "agent-voice" } });
    expect(route.answer.steps[0]).toMatchObject({ decidedBy: "agent", fixed: true });
    expect(route.answer.steps[0]?.candidates[0]?.access).toBe("named");
  });

  it("follows the list for an agent with no voice of its own, failing over, and names what it passed by", () => {
    const route = resolveSpeaking({ fn: "spoken-reply", agentId: "general" }, deps({ allowed: ["elevenlabs"] }));
    expect("providers" in route && route.providers).toEqual(["microsoft", "elevenlabs"]);
    const step = route.answer.steps[0];
    expect(step).toMatchObject({ provider: "microsoft", decidedBy: "list", fixed: false });
    expect(step?.candidates).toEqual([
      { provider: "microsoft", access: "automatic" },
      { provider: "elevenlabs", access: "allowed" },
    ]);
    expect(step?.passedBy).toEqual([{ key: "openai", why: "not connected" }]);

    const first = resolveSpeaking({ fn: "spoken-reply", firstOnly: true }, deps());
    expect("providers" in first && first.providers).toEqual(["microsoft"]);
  });

  it("refuses a provider turned off for spoken replies, named or the agent's own", () => {
    const off = deps({ turnedOff: (provider) => provider === "elevenlabs", ownProvider: () => "elevenlabs" });
    for (const route of [
      resolveSpeaking({ fn: "spoken-reply", named: "elevenlabs" }, off),
      resolveSpeaking({ fn: "spoken-reply", agentId: "main" }, off),
    ]) {
      expect(route).toMatchObject({ refusal: { code: "provider_turned_off", provider: "elevenlabs" } });
      expect(route.answer.refusal?.message).toBe("elevenlabs is turned off for spoken replies.");
    }
  });

  it("refuses a provider the agent names while its row waits for the operator's OK, and not one the operator names", () => {
    const held = deps({
      heldRefusal: (provider) => (provider === "openai" ? "openai waits for the operator's OK" : undefined),
    });
    const byAgent = resolveSpeaking({ fn: "spoken-reply", named: "openai", namedByAgent: true }, held);
    expect(byAgent).toMatchObject({ refusal: { code: "needs_ok", message: "openai waits for the operator's OK" } });
    const byOperator = resolveSpeaking({ fn: "spoken-reply", named: "openai" }, held);
    expect(byOperator).toMatchObject({ providers: ["openai"], bound: { why: "named" } });
  });
});
