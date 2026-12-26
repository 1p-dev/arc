import { describe, expect, it } from "vitest";
import type { SessionEntry } from "../config/sessions/types.js";
import { autoPinOrigin, isAutoPinOn, moveAutoModelPin, stillOnAutoPin } from "./auto-model-pin.js";

const REFUSED = { provider: "anthropic", model: "claude-newest" };
const SERVED = { provider: "anthropic", model: "claude-before" };

function chat(over: Partial<SessionEntry> = {}): SessionEntry {
  return {
    sessionId: "chat",
    updatedAt: 1,
    providerOverride: "anthropic",
    modelOverride: "claude-newest",
    modelInitiatedBy: "auto",
    autoModelChoice: { via: "auto", model: "anthropic/claude-newest" },
    authProfileOverride: "anthropic:plan",
    authProfileOverrideSource: "auto",
    fallbackNoticeSelectedModel: "anthropic/claude-newest",
    ...over,
  };
}

describe("moveAutoModelPin", () => {
  it("moves the pin to the model that answered, on the same account and still as Auto's", () => {
    const entry = chat({ modelOverride: "claude-newest@anthropic:plan" });
    expect(moveAutoModelPin(entry, REFUSED, SERVED)).toBe(true);
    expect(entry).toMatchObject({
      modelOverride: "claude-before@anthropic:plan",
      modelInitiatedBy: "auto",
      autoModelChoice: { via: "auto", model: "anthropic/claude-before" },
      authProfileOverride: "anthropic:plan",
    });
    expect(entry.fallbackNoticeSelectedModel).toBeUndefined();
    expect(isAutoPinOn(entry, SERVED)).toBe(true);
  });

  it.each([
    ["a person's pick", chat({ modelInitiatedBy: undefined }), SERVED],
    ["an agent's pick", chat({ modelInitiatedBy: "agent" }), SERVED],
    ["another model picked while the turn ran", chat({ modelOverride: "claude-other" }), SERVED],
    ["a chat with no pin", chat({ modelOverride: undefined }), SERVED],
    ["an answer from another provider", chat(), { provider: "kimi", model: "kimi-test" }],
  ])("leaves %s", (_name, entry, served) => {
    const before = structuredClone(entry);
    expect(moveAutoModelPin(entry, REFUSED, served)).toBe(false);
    expect(entry).toEqual(before);
  });
});

it("keeps the rule Auto chose from when its pin moves", () => {
  const entry = chat({ autoModelChoice: { via: "auto", model: "anthropic/claude-newest", rule: "limited" } });
  expect(moveAutoModelPin(entry, REFUSED, SERVED)).toBe(true);
  expect(entry.autoModelChoice).toEqual({ via: "auto", model: "anthropic/claude-before", rule: "limited" });
});

describe("stillOnAutoPin", () => {
  it("holds for a thread on its parent's pin until the thread gets one of its own", () => {
    const ofParent = { via: "auto", ofParent: true } as const;
    expect(stillOnAutoPin(chat({ modelOverride: undefined }), REFUSED, ofParent)).toBe(true);
    expect(stillOnAutoPin(chat({ modelOverride: "claude-other" }), REFUSED, ofParent)).toBe(false);
    expect(stillOnAutoPin(chat(), REFUSED, { via: "auto" })).toBe(true);
    expect(stillOnAutoPin(chat({ modelOverride: undefined }), REFUSED, { via: "auto" })).toBe(false);
  });
});

describe("autoPinOrigin", () => {
  it("says how Auto came to the pin, and nothing for anyone else's", () => {
    expect(autoPinOrigin(chat())).toEqual({ via: "auto" });
    expect(
      autoPinOrigin(
        chat({ autoModelChoice: { via: "classified", model: "anthropic/claude-newest", route: "coding" } }),
      ),
    ).toEqual({ via: "classified", scope: "coding" });
    expect(
      autoPinOrigin(chat({ autoModelChoice: { via: "auto", model: "anthropic/claude-newest", rule: "limited" } })),
    ).toEqual({ via: "auto", ruleId: "limited" });
    expect(autoPinOrigin(chat({ autoModelChoice: undefined }))).toEqual({ via: "auto" });
    expect(autoPinOrigin(chat({ modelOverride: "claude-newest@anthropic:plan" }))).toEqual({
      via: "auto",
      profileId: "anthropic:plan",
    });
    expect(autoPinOrigin(chat({ modelInitiatedBy: undefined }))).toBeUndefined();
    expect(autoPinOrigin(chat({ modelOverride: undefined }))).toBeUndefined();
  });
});
