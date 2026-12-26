import { describe, expect, it } from "vitest";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import type { EvaluateAvailabilityDeps } from "./evaluate.js";
import { knownCanBill } from "./known-can-bill.js";

const MODEL = { provider: "anthropic", model: "claude-opus-5-5" };

const PLAN = {
  type: "oauth",
  provider: "anthropic",
  access: "a",
  refresh: "r",
  expires: Date.now() + 3_600_000,
} as const;
const KEY = { type: "api_key", provider: "anthropic", key: "sample-key" } as const; // secret-scan-ok: inert fixture

function depsWith(profiles: AuthProfileStore["profiles"], blocked: string[] = []): EvaluateAvailabilityDeps {
  return {
    store: { version: 1, profiles },
    providers: [],
    readPool: () => undefined,
    readLegacyProviderOrder: () => [],
    ignoredModelKeys: new Set(),
    modelSwitches: { allowed: [], blocked, off: [] },
    isExtensionInstalled: () => true,
  };
}

describe("knownCanBill", () => {
  const PLAN_ONLY = { ...PLAN, metadata: { paidExtra: "off" } };

  it("is false for a model the operator blocked when every account is a plan with nothing to pay past it", () => {
    const deps = depsWith({ "anthropic:plan": PLAN_ONLY }, ["anthropic/claude-opus-5-5"]);
    expect(knownCanBill("chat", MODEL, deps)).toBe(false);
  });

  it("is true for a plan that can cost extra, and for one whose provider has not said", () => {
    const extra = { ...PLAN, metadata: { paidExtra: "on" } };
    expect(knownCanBill("chat", MODEL, depsWith({ "anthropic:plan": extra }))).toBe(true);
    expect(knownCanBill("chat", MODEL, depsWith({ "anthropic:plan": PLAN }))).toBe(true);
    expect(knownCanBill("chat", MODEL, depsWith({ "anthropic:one": PLAN_ONLY, "anthropic:two": PLAN }))).toBe(true);
  });

  it("is true when any account of the provider bills, whichever comes first", () => {
    expect(knownCanBill("chat", MODEL, depsWith({ "anthropic:key": KEY }))).toBe(true);
    expect(knownCanBill("chat", MODEL, depsWith({ "anthropic:plan": PLAN_ONLY, "anthropic:key": KEY }))).toBe(true);
  });

  it("is undefined when no account is stored to tell by", () => {
    expect(knownCanBill("chat", MODEL, depsWith({}))).toBeUndefined();
  });
});
