// Which accounts are Player One AI plan accounts (A-1201-11): keyed on the provider and the plan- marker alone.
import { describe, expect, it } from "vitest";
import {
  hasProtectedPlanCheckMetaKey,
  isPlayerOneAiModel,
  isPlayerOnePlanAccount,
  mergePreservingPlanCheckMeta,
  playerOnePlanAccountName,
  playerOnePlanIdOfProfile,
  playerOnePlanProfileId,
  withoutPlanModelsMeta,
} from "./player-one-plans.js";

describe("Player One AI plan accounts", () => {
  it("are player-one-provider profiles with the plan- marker, and nothing else", () => {
    expect(isPlayerOnePlanAccount("player-one-provider:plan-trial")).toBe(true);
    expect(playerOnePlanIdOfProfile("player-one-provider:plan-trial")).toBe("trial");
    for (const other of [
      "player-one-provider:default",
      "player-one-provider:planned",
      "cliproxy:plan-trial",
      "cliproxy:default",
      "player-one-voice:platform",
      "player-one-provider:plan-",
      "player-one-provider:plan-../x",
      undefined,
      null,
    ]) {
      expect(isPlayerOnePlanAccount(other)).toBe(false);
    }
  });

  it("build their profile id and name from the plan, refusing an id that is not plain", () => {
    expect(playerOnePlanProfileId("trial-2026_a")).toBe("player-one-provider:plan-trial-2026_a");
    expect(() => playerOnePlanProfileId("a/b")).toThrow();
    expect(() => playerOnePlanProfileId("x".repeat(65))).toThrow();
    expect(playerOnePlanAccountName("Free trial")).toBe("Player One · Free trial");
  });

  it("keep the marker server-owned across provider edits", () => {
    expect(hasProtectedPlanCheckMetaKey({ planCheck: undefined })).toBe(true);
    expect(hasProtectedPlanCheckMetaKey({ label: "x" })).toBe(false);
    expect(hasProtectedPlanCheckMetaKey(undefined)).toBe(false);
    expect(mergePreservingPlanCheckMeta({ label: "new" }, { label: "old", planCheck: { at: 1 } })).toEqual({
      label: "new",
      planCheck: { at: 1 },
    });
    expect(mergePreservingPlanCheckMeta({ label: "new" }, { label: "old" })).toEqual({ label: "new" });
  });

  it("name the plan row by the provider and the stable id alone", () => {
    expect(isPlayerOneAiModel("player-one-provider", "player-one-ai")).toBe(true);
    expect(isPlayerOneAiModel("cliproxy", "player-one-ai")).toBe(false);
    expect(isPlayerOneAiModel("player-one-provider", "claude-haiku-5-5")).toBe(false);
    expect(isPlayerOneAiModel(undefined, "player-one-ai")).toBe(false);
  });

  it("leave the plans' real models out of what a client or the config sees, and nothing else", () => {
    const meta = { label: "x", planCheck: { at: 1, outcome: "ok", models: { trial: { ref: "a/b" } } } };
    expect(withoutPlanModelsMeta(meta)).toEqual({ label: "x", planCheck: { at: 1, outcome: "ok" } });
    expect(meta.planCheck.models).toBeDefined();
    const plain = { label: "x", planCheck: { at: 1 } };
    expect(withoutPlanModelsMeta(plain)).toBe(plain);
    expect(withoutPlanModelsMeta(undefined)).toBeUndefined();
  });
});
