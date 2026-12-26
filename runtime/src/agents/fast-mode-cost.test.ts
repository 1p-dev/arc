import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountKind } from "../canon/account-kind.js";
import { FAST_MODE_COST_LINES, FAST_MODE_HARNESS_TEXT } from "../config/sessions/chat-fast-mode.js";
import type { SessionEntry } from "../config/sessions/types.js";

const accounts = vi.hoisted(() => ({ kinds: {} as Record<string, string>, extra: "" }));

vi.mock("./model-billing.js", () => ({
  accountKindOfProfile: (provider: string, profileId: string) =>
    profileId.startsWith(`${provider}:`) ? (accounts.kinds[profileId] as AccountKind | undefined) : undefined,
  billingPhraseOfAccount: (_provider: string, profileId: string) =>
    profileId === accounts.extra ? "plan_can_cost_extra" : "in_your_plan",
  storedAccountIdsOf: (provider: string) => Object.keys(accounts.kinds).filter((id) => id.startsWith(`${provider}:`)),
}));
vi.mock("../catalog/curated-models.js", () => ({
  curatedFastMode: (_provider: string, model: string) =>
    model === "fast-model" ? { kind: "service-tier", tier: "priority" } : undefined,
}));

const { fastModeOnAnswer } = await import("./fast-mode-cost.js");

const answer = (provider: string, model = "fast-model") => fastModeOnAnswer({ provider, model });
const on = (cost: string) => ({ text: `Fast mode is on for this chat. ${cost}`, hasEffect: true });
const NO_EFFECT = { text: FAST_MODE_COST_LINES.claudePlan, hasEffect: false };

describe("fastModeOnAnswer", () => {
  beforeEach(() => {
    accounts.kinds = {
      "openai:key": "api",
      "openai-codex:plan": "subscription",
      "anthropic:plan": "subscription",
      "anthropic:key": "api",
    };
    accounts.extra = "";
  });

  it("names a cost only when all of the provider's accounts agree", () => {
    expect(answer("openai")).toEqual(on(FAST_MODE_COST_LINES.apiKey));
    expect(answer("openai-codex")).toEqual(on(FAST_MODE_COST_LINES.plan));
    expect(answer("anthropic")).toEqual(on(FAST_MODE_COST_LINES.unknown));
    delete accounts.kinds["anthropic:key"];
    expect(answer("anthropic")).toEqual(NO_EFFECT);
  });

  it("names the key price on a ChatGPT plan too, as the chat can be moved to a key later", () => {
    expect(answer("openai-codex").text).toContain("On an API key it costs twice the price.");
  });

  it("says it has no effect in a chat on a coding harness, and names no price there", () => {
    const answered = fastModeOnAnswer({
      provider: "openai",
      model: "fast-model",
      sessionEntry: { acp: {} as NonNullable<SessionEntry["acp"]> },
    });
    expect(answered).toEqual({ text: FAST_MODE_HARNESS_TEXT, hasEffect: false });
  });

  it("promises no price for an account behind a router", () => {
    accounts.kinds["openai-codex:via:cliproxy:a1"] = "subscription";
    delete accounts.kinds["anthropic:key"];
    accounts.kinds["anthropic:via:cliproxy:a2"] = "subscription";
    expect(answer("openai-codex")).toEqual(on(FAST_MODE_COST_LINES.unknown));
    expect(answer("anthropic")).toEqual(on(FAST_MODE_COST_LINES.unknown));
  });

  it("says a plan that bills past its allowance can cost more, and a Claude plan still that it has no effect", () => {
    accounts.extra = "openai-codex:plan";
    expect(answer("openai-codex")).toEqual(on(FAST_MODE_COST_LINES.unknown));
    delete accounts.kinds["anthropic:key"];
    accounts.extra = "anthropic:plan";
    expect(answer("anthropic")).toEqual(NO_EFFECT);
  });

  it("says it can cost more where nothing tells what it costs", () => {
    expect(answer("somewhere-else")).toEqual(on(FAST_MODE_COST_LINES.unknown));
    expect(answer("openai", "no-fast-mode")).toEqual(on(FAST_MODE_COST_LINES.unknown));
    // Its rows take over the maker's fast mode, whose rate it doesn't have to share.
    for (const kind of ["api", "subscription", "included"]) {
      accounts.kinds["player-one-provider:own"] = kind;
      expect(answer("player-one-provider"), kind).toEqual(on(FAST_MODE_COST_LINES.unknown));
    }
  });
});
