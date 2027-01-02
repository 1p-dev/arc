import fs from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { resolveAuthStorePath } from "../agents/auth-profiles/paths.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  ensureAuthProfileStore,
  saveAuthProfileStore,
} from "../agents/auth-profiles/store.js";
import { applyPlayerOnePlanModel } from "../agents/providers/player-one-plan-models.js";
import type { ResolvedRoute } from "../agents/routing/router.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { withStateDirEnv } from "../test-helpers/state-dir-env.js";
import { resolveGonePlanPinFallback } from "./gone-plan-pin.js";

const ACTIVE_ROUTE: ResolvedRoute = {
  primary: { provider: "cliproxy", model: "claude-haiku-5-5" },
  fallbacks: [],
  source: "platform",
};

const EMPTY_ROUTE: ResolvedRoute = {
  fallbacks: [],
  source: "none",
  reason: "no provider is connected",
};

function makeEntry(overrides: Partial<SessionEntry> = {}): SessionEntry {
  return {
    sessionId: "sess-gone-plan",
    updatedAt: 1,
    providerOverride: "player-one-trial",
    modelOverride: "player-one-ai",
    ...overrides,
  } as SessionEntry;
}

afterEach(() => {
  applyPlayerOnePlanModel(undefined);
});

describe("resolveGonePlanPinFallback", () => {
  it("reports the chat's answering route model when Player One AI is gone, without mutating the entry", async () => {
    await withStateDirEnv("gone-plan-pin-route-", async () => {
      applyPlayerOnePlanModel(undefined);
      saveAuthProfileStore({ version: 1, profiles: {} });
      const entry = makeEntry();
      const before = structuredClone(entry);

      const fallback = resolveGonePlanPinFallback({ entry, route: ACTIVE_ROUTE });
      expect(fallback).toEqual({
        active: true,
        pinnedModel: "player-one-trial/player-one-ai",
        fallbackModel: "cliproxy/claude-haiku-5-5",
        reason: "plan_model_gone",
        pinGone: true,
      });
      expect(fallback?.retryAt).toBeUndefined();
      expect(entry).toEqual(before);
    });
  });

  it("reports empty fallbackModel when no other account may answer", async () => {
    await withStateDirEnv("gone-plan-pin-none-", async () => {
      applyPlayerOnePlanModel(undefined);
      saveAuthProfileStore({ version: 1, profiles: {} });
      const entry = makeEntry();

      expect(resolveGonePlanPinFallback({ entry, route: EMPTY_ROUTE })).toEqual({
        active: true,
        pinnedModel: "player-one-trial/player-one-ai",
        fallbackModel: "",
        reason: "plan_model_gone",
        pinGone: true,
      });
    });
  });

  it("recognizes legacy player-one-provider/player-one-ai, combined refs, and @profile pins", async () => {
    await withStateDirEnv("gone-plan-pin-legacy-", async () => {
      applyPlayerOnePlanModel(undefined);
      saveAuthProfileStore({ version: 1, profiles: {} });

      expect(
        resolveGonePlanPinFallback({
          entry: makeEntry({ providerOverride: "player-one-provider", modelOverride: "player-one-ai" }),
          route: ACTIVE_ROUTE,
        }),
      ).toMatchObject({
        pinnedModel: "player-one-provider/player-one-ai",
        fallbackModel: "cliproxy/claude-haiku-5-5",
        pinGone: true,
      });

      expect(
        resolveGonePlanPinFallback({
          entry: makeEntry({ providerOverride: undefined, modelOverride: "player-one-trial/player-one-ai@plan-1" }),
          route: ACTIVE_ROUTE,
        }),
      ).toMatchObject({
        pinnedModel: "player-one-trial/player-one-ai",
        fallbackModel: "cliproxy/claude-haiku-5-5",
        pinGone: true,
      });
    });
  });

  it("skips player-one-ai if still in route.primary and picks the first real fallback", async () => {
    await withStateDirEnv("gone-plan-pin-skip-self-", async () => {
      applyPlayerOnePlanModel(undefined);
      saveAuthProfileStore({ version: 1, profiles: {} });

      const route: ResolvedRoute = {
        primary: { provider: "player-one-trial", model: "player-one-ai" },
        fallbacks: ["player-one-provider/player-one-ai", "anthropic/claude-haiku-5-5"],
        source: "default",
      };
      expect(resolveGonePlanPinFallback({ entry: makeEntry(), route })?.fallbackModel).toBe(
        "anthropic/claude-haiku-5-5",
      );
    });
  });

  it("returns undefined while a plan holds Player One AI, for ordinary pins, and for coding-harness chats", async () => {
    await withStateDirEnv("gone-plan-pin-guards-", async () => {
      saveAuthProfileStore({ version: 1, profiles: {} });

      expect(
        resolveGonePlanPinFallback({
          entry: makeEntry({ providerOverride: "anthropic", modelOverride: "claude-haiku-5-5" }),
          route: ACTIVE_ROUTE,
        }),
      ).toBeUndefined();

      expect(
        resolveGonePlanPinFallback({
          entry: makeEntry({ acp: { backend: "claude" } as SessionEntry["acp"] }),
          route: ACTIVE_ROUTE,
        }),
      ).toBeUndefined();

      applyPlayerOnePlanModel({
        planId: "trial",
        displayName: "Player One AI",
        model: { ref: "anthropic/claude-haiku-5-5", tools: [] },
      });
      expect(resolveGonePlanPinFallback({ entry: makeEntry(), route: ACTIVE_ROUTE })).toBeUndefined();
    });
  });

  it("returns undefined when the account store cannot be read", async () => {
    await withStateDirEnv("gone-plan-pin-unreadable-", async () => {
      applyPlayerOnePlanModel(undefined);
      saveAuthProfileStore({ version: 1, profiles: {} });
      const storeFile = resolveAuthStorePath();
      const intact = fs.readFileSync(storeFile, "utf8");
      fs.writeFileSync(storeFile, "{ damaged", "utf8");
      clearRuntimeAuthProfileStoreSnapshots();
      try {
        expect(resolveGonePlanPinFallback({ entry: makeEntry(), route: ACTIVE_ROUTE })).toBeUndefined();
      } finally {
        fs.writeFileSync(storeFile, intact, "utf8");
        clearRuntimeAuthProfileStoreSnapshots();
        ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
      }
    });
  });
});
