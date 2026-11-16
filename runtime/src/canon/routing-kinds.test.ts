import { describe, expect, it } from "vitest";
import { LISTED_KINDS } from "../agents/routing/kind-resolver.js";
import { BILLING_PHRASE_LABELS, BILLING_PHRASES, billingPhraseOfRow, phraseCanBill } from "./billing-phrase.js";
import {
  ACCOUNT_USE_KINDS,
  accountUseOf,
  isRoutingKind,
  ROUTING_KIND_LABELS,
  ROUTING_KINDS,
  SIGN_IN_KINDS,
  signInServesImageGeneration,
} from "./routing-kinds.js";

describe("the one list of routing kinds (canon)", () => {
  it("is chat and every kind the kind resolver lists, and names each in the pages' words", () => {
    expect(ROUTING_KINDS[0]).toBe("chat");
    for (const kind of LISTED_KINDS) {
      expect(ROUTING_KINDS, `${kind} is a listed kind the canon does not know`).toContain(kind);
    }
    for (const kind of ROUTING_KINDS) {
      expect(ROUTING_KIND_LABELS[kind].length).toBeGreaterThan(2);
    }
    expect(new Set(ROUTING_KINDS).size).toBe(ROUTING_KINDS.length);
  });

  // Voice routing, 2026-11-16 (agreed with the sweep lane): a call's lists are no account use of their own.
  it("reads a call's lists under the account's Live calls use, and offers neither as a use", () => {
    expect(ROUTING_KIND_LABELS["call-listening"]).toBe("Listening on calls");
    expect(ROUTING_KIND_LABELS.realtime).toBe("Realtime");
    expect(accountUseOf("call-listening")).toBe("live-voice");
    expect(accountUseOf("realtime")).toBe("live-voice");
    expect(accountUseOf("transcription")).toBe("transcription");
    expect(ACCOUNT_USE_KINDS).not.toContain("call-listening");
    expect(ACCOUNT_USE_KINDS).not.toContain("realtime");
    expect(ACCOUNT_USE_KINDS).toEqual(ROUTING_KINDS.filter((kind) => kind !== "call-listening" && kind !== "realtime"));
  });

  it("recognises its own ids only", () => {
    expect(isRoutingKind("pdf-reading")).toBe(true);
    expect(isRoutingKind("speech")).toBe(false);
  });

  it("says a sign-in serves chat and what runs as chat, and makes images only where an adapter signs in", () => {
    expect([...SIGN_IN_KINDS]).toEqual(["chat", "image-description", "pdf-reading"]);
    expect(signInServesImageGeneration("openai-codex")).toBe(true);
    expect(signInServesImageGeneration("anthropic")).toBe(false);
  });
});

describe("the five billing phrases (canon)", () => {
  it("are the ones the pages show, and only a key or a use charged apart can bill", () => {
    expect(BILLING_PHRASES.map((phrase) => BILLING_PHRASE_LABELS[phrase])).toEqual([
      "In your plan",
      "Included",
      "Free",
      "Pay per use",
      "Plan, can cost extra",
    ]);
    expect(BILLING_PHRASES.filter(phraseCanBill)).toEqual(["pay_per_use", "plan_can_cost_extra"]);
  });

  it("derives the phrase from the account's kind, a keyless provider, and a use charged apart", () => {
    expect(billingPhraseOfRow({ accountKind: "api" })).toBe("pay_per_use");
    expect(billingPhraseOfRow({ accountKind: "subscription" })).toBe("in_your_plan");
    expect(billingPhraseOfRow({ accountKind: "subscription", chargedApart: true })).toBe("plan_can_cost_extra");
    expect(billingPhraseOfRow({ accountKind: "included" })).toBe("included");
    expect(billingPhraseOfRow({ accountKind: "api", keyless: true })).toBe("free");
    // An account whose kind the rule cannot tell is read as the answer that can bill.
    expect(billingPhraseOfRow({ accountKind: undefined })).toBe("pay_per_use");
  });
});
