import { describe, expect, it } from "vitest";
import { applyRunChanges } from "./run-changes.js";
import type { SessionEntry } from "./types.js";

const row = (fields: Partial<SessionEntry> = {}): SessionEntry => ({ sessionId: "s1", updatedAt: 100, ...fields });

describe("applyRunChanges", () => {
  it("writes what the run changed and keeps what others changed", () => {
    const base = row({ systemSent: false, title: "Old", thinkingLevel: "low" });
    const next = applyRunChanges({
      base,
      run: { ...base, systemSent: true, totalTokens: 12, updatedAt: 200 },
      live: { ...base, title: "New", thinkingLevel: undefined, updatedAt: 300 },
    });
    expect(next).toMatchObject({ systemSent: true, totalTokens: 12, title: "New", updatedAt: 300 });
    expect(next.thinkingLevel).toBeUndefined();
  });

  it("clears a field the run cleared", () => {
    const base = row({ lastTo: "somewhere" });
    const next = applyRunChanges({ base, run: { ...base, lastTo: undefined }, live: { ...base } });
    expect(next).not.toHaveProperty("lastTo");
  });

  it("keeps a model picked meanwhile, and doesn't record the run's model or account over it", () => {
    const base = row({ modelProvider: "openai", model: "first" });
    const next = applyRunChanges({
      base,
      run: { ...base, model: "second", contextTokens: 5, authProfileOverride: "openai:a", totalTokens: 7 },
      live: row({ providerOverride: "anthropic", modelOverride: "picked", authProfileOverride: "anthropic:b" }),
    });
    expect(next).toMatchObject({
      providerOverride: "anthropic",
      modelOverride: "picked",
      authProfileOverride: "anthropic:b",
      totalTokens: 7,
    });
    expect(next).not.toHaveProperty("model");
    expect(next).not.toHaveProperty("contextTokens");
  });

  it("doesn't tell of a move the run made when somebody picked a model meanwhile", () => {
    const base = row({ providerOverride: "openai", modelOverride: "first", modelInitiatedBy: "auto" });
    const repinNotice = { oldModel: "openai/first", newModel: "openai/second", reason: "off", at: 5 };
    const run = { ...base, modelOverride: "second@openai:a", modelAccountByArc: true as const, repinNotice };
    const live = row({ providerOverride: "anthropic", modelOverride: "picked" });
    const next = applyRunChanges({ base, run, live });
    expect(next).toMatchObject({ providerOverride: "anthropic", modelOverride: "picked" });
    expect(next).not.toHaveProperty("repinNotice");
    expect(next).not.toHaveProperty("modelAccountByArc");
    const { modelOverride, modelAccountByArc } = run;
    const moved = { modelOverride, modelAccountByArc, repinNotice };
    expect(applyRunChanges({ base, run, live: { ...base } })).toMatchObject(moved);
  });

  it("keeps an account picked meanwhile with everything recorded beside it", () => {
    const base = row({ authProfileOverride: "openai:a", authProfileOverrideSource: "auto" });
    const next = applyRunChanges({
      base,
      run: { ...base, authProfileOverride: "openai:c", authProfileOverrideCompactionCount: 2, model: "used" },
      live: { ...base, authProfileOverride: "openai:b", authProfileOverrideSource: "user" },
    });
    expect(next).toMatchObject({ authProfileOverride: "openai:b", authProfileOverrideSource: "user", model: "used" });
    expect(next).not.toHaveProperty("authProfileOverrideCompactionCount");
  });

  it("keeps the accounts fast mode was turned on for meanwhile, and writes the run's when nobody did", () => {
    const base = row({ authProfileOverride: "openai:plan", authProfileOverrideSource: "auto" });
    const run = { ...base, authProfileOverride: "openai:key", fastModeFor: { accounts: ["openai:plan"], at: 5 } };
    const turnedOn = {
      fastMode: true,
      fastModeCostShown: true as const,
      fastModeFor: { accounts: ["openai:key"], at: 6 },
    };
    expect(applyRunChanges({ base, run, live: { ...base, ...turnedOn } })).toMatchObject(turnedOn);
    expect(applyRunChanges({ base, run, live: { ...base } }).fastModeFor).toEqual(run.fastModeFor);
  });

  it("writes the run's account when nobody picked one", () => {
    const base = row();
    const run = { ...base, authProfileOverride: "openai:a", authProfileOverrideSource: "auto" as const };
    expect(applyRunChanges({ base, run, live: { ...base } })).toMatchObject({
      authProfileOverride: "openai:a",
      authProfileOverrideSource: "auto",
    });
  });

  it("writes the run's token counts together when the stored ones were marked stale meanwhile", () => {
    const base = row({ totalTokens: 50, totalTokensFresh: true, cacheRead: 40, usageModel: "used" });
    const next = applyRunChanges({
      base,
      run: { ...base, totalTokens: 60 },
      live: row({ totalTokensFresh: false }),
    });
    expect(next).toMatchObject({ totalTokens: 60, totalTokensFresh: true, cacheRead: 40, usageModel: "used" });
  });

  it("keeps token counts marked stale meanwhile when the run measured nothing", () => {
    const base = row({ totalTokens: 50, totalTokensFresh: true });
    const next = applyRunChanges({
      base,
      run: { ...base, systemSent: true },
      live: row({ totalTokensFresh: false }),
    });
    expect(next).toMatchObject({ systemSent: true, totalTokensFresh: false });
    expect(next.totalTokens).toBeUndefined();
  });

  it("leaves a chat that was reset meanwhile as it is", () => {
    const base = row();
    const live = row({ sessionId: "s2", title: "Fresh" });
    expect(applyRunChanges({ base, run: { ...base, totalTokens: 9 }, live })).toBe(live);
  });
});
