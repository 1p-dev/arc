import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { reconcileAuthProfileStoreReferences } from "./integrity.js";
import {
  accountOwnerBillingView,
  clearModelOwnerBillingOverrides,
  clearProviderOwnerBilling,
  resolveStoredProfileOwnerBilling,
  setAccountOwnerBilling,
  setModelOwnerBilling,
  supportsOwnerBillingProvider,
} from "./owner-billing.js";
import { upsertAuthProfileWithLock as upsertAuthProfileWithLockFull } from "./profiles.js";
import { clearRuntimeAuthProfileStoreSnapshots, loadAuthProfileStoreForAgent, saveAuthProfileStore } from "./store.js";
import type { AuthProfileStore } from "./types.js";
import { upsertAuthProfileWithLock } from "./upsert-with-lock.js";

const tempDirs: string[] = [];

function makeAgentDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-owner-billing-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  clearRuntimeAuthProfileStoreSnapshots();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("auth-profiles owner-billing eligibility and persistence", () => {
  it("allows custom and uncurated router providers, refuses curated (incl. player-one-provider), machine, fixture, and included providers", () => {
    expect(supportsOwnerBillingProvider("1p-provider", { type: "api_key" })).toBe(true);
    expect(supportsOwnerBillingProvider("my-custom-router", { type: "api_key" })).toBe(true);
    expect(supportsOwnerBillingProvider("cliproxy", { type: "api_key" })).toBe(true);

    // P2-5: curated providers (including player-one-provider, which bills through the platform repo, and openrouter) are excluded.
    expect(supportsOwnerBillingProvider("player-one-provider", { type: "api_key" })).toBe(false);
    expect(supportsOwnerBillingProvider("openrouter", { type: "api_key" })).toBe(false);
    expect(supportsOwnerBillingProvider("anthropic", { type: "api_key" })).toBe(false);
    expect(supportsOwnerBillingProvider("openai", { type: "api_key" })).toBe(false);
    expect(supportsOwnerBillingProvider("openai-codex", { type: "oauth" })).toBe(false);
    expect(supportsOwnerBillingProvider("google-antigravity", { type: "machine" })).toBe(false);
    expect(supportsOwnerBillingProvider("player-one-test-harness", { type: "api_key" })).toBe(false);
    expect(supportsOwnerBillingProvider("player-one-voice", { type: "api_key" })).toBe(false);
  });

  it("writes, reads, preserves across reconnect upsert, and cleans up on profile deletion without mutating routing state", async () => {
    const prevSingle = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    try {
      const agentDir = makeAgentDir();
      const initial: AuthProfileStore = {
        version: 1,
        profiles: {
          "1p-provider:default": { type: "api_key", provider: "1p-provider", key: "sk-custom" },
          "anthropic:api": { type: "api_key", provider: "anthropic", key: "sk-ant" },
        },
        accountPlace: { "1p-provider:default": "not_routable" },
        operatorDisabled: { "1p-provider:default": { setAt: 1000 } },
      };
      saveAuthProfileStore(initial, agentDir);

      // Curated non-router provider is rejected at the service layer.
      const refused = await setAccountOwnerBilling({
        profileId: "anthropic:api",
        mode: "flat_rate",
        agentDir,
        now: 1700000000000,
      });
      expect(refused).toEqual({ ok: false, error: "not_configurable" });

      // Custom connection accepts connection default + per-model override.
      const setConn = await setAccountOwnerBilling({
        profileId: "1p-provider:default",
        mode: "flat_rate",
        agentDir,
        now: 1700000000000,
      });
      expect(setConn.ok).toBe(true);

      const setModel = await setModelOwnerBilling({
        profileId: "1p-provider:default",
        modelId: "claude-opus-4-6",
        mode: "pay_per_use",
        agentDir,
        now: 1700000001000,
      });
      expect(setModel.ok).toBe(true);

      // Verify D-1130: setting Flat rate never mutated accountPlace or operatorDisabled.
      let loaded = loadAuthProfileStoreForAgent(agentDir);
      expect(loaded.accountPlace?.["1p-provider:default"]).toBe("not_routable");
      expect(loaded.operatorDisabled?.["1p-provider:default"]).toEqual({ setAt: 1000 });
      expect(resolveStoredProfileOwnerBilling(loaded, "1p-provider:default").mode).toBe("flat_rate");
      expect(resolveStoredProfileOwnerBilling(loaded, "1p-provider:default", "claude-opus-4-6").mode).toBe(
        "pay_per_use",
      );
      expect(accountOwnerBillingView(loaded, "anthropic:api")).toBeUndefined();
      expect(accountOwnerBillingView(loaded, "1p-provider:default")?.configurable).toBe(true);

      // Reconnecting the credential via upsertAuthProfileWithLock preserves ownerBilling.
      await upsertAuthProfileWithLock({
        profileId: "1p-provider:default",
        credential: { type: "api_key", provider: "1p-provider", key: "sk-custom-rotated" },
        agentDir,
      });
      clearRuntimeAuthProfileStoreSnapshots();
      loaded = loadAuthProfileStoreForAgent(agentDir);
      expect(resolveStoredProfileOwnerBilling(loaded, "1p-provider:default").mode).toBe("flat_rate");
      expect(resolveStoredProfileOwnerBilling(loaded, "1p-provider:default", "claude-opus-4-6").mode).toBe(
        "pay_per_use",
      );

      // Clearing per-model overrides preserves connection default; clearing connection default returns to Not set.
      const clearedModels = await clearModelOwnerBillingOverrides({ profileId: "1p-provider:default", agentDir });
      expect(clearedModels.ok).toBe(true);
      clearRuntimeAuthProfileStoreSnapshots();
      loaded = loadAuthProfileStoreForAgent(agentDir);
      expect(resolveStoredProfileOwnerBilling(loaded, "1p-provider:default", "claude-opus-4-6").mode).toBe("flat_rate");

      const clearedConn = await setAccountOwnerBilling({ profileId: "1p-provider:default", mode: null, agentDir });
      expect(clearedConn.ok).toBe(true);
      clearRuntimeAuthProfileStoreSnapshots();
      loaded = loadAuthProfileStoreForAgent(agentDir);
      expect(loaded.ownerBilling).toBeUndefined();
      expect(resolveStoredProfileOwnerBilling(loaded, "1p-provider:default").mode).toBe("not_set");

      // Re-add and verify integrity cleanup removes orphaned ownerBilling when profile is deleted.
      await setAccountOwnerBilling({ profileId: "1p-provider:default", mode: "free", agentDir, now: 1700000002000 });
      clearRuntimeAuthProfileStoreSnapshots();
      loaded = loadAuthProfileStoreForAgent(agentDir);
      delete loaded.profiles["1p-provider:default"];
      reconcileAuthProfileStoreReferences(loaded);
      expect(loaded.ownerBilling).toBeUndefined();
    } finally {
      if (prevSingle === undefined) {
        delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
      } else {
        process.env.PLAYER_ONE_AUTH_SINGLE_STORE = prevSingle;
      }
    }
  });

  it("stores an agent's confirmed choice with its session and why, and reads it back as the agent's", async () => {
    const prevSingle = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    try {
      const agentDir = makeAgentDir();
      saveAuthProfileStore(
        {
          version: 1,
          profiles: { "cliproxy:default": { type: "api_key", provider: "cliproxy", key: "fake-test-key" } }, // secret-scan-ok: fake
        },
        agentDir,
      );
      const setBy = { by: "agent" as const, session: "agent:main:main", reason: "runs on subscriptions" };
      expect(
        (
          await setAccountOwnerBilling({
            profileId: "cliproxy:default",
            mode: "flat_rate",
            agentDir,
            now: 1700000000000,
            setBy,
          })
        ).ok,
      ).toBe(true);
      expect(
        (await setModelOwnerBilling({ profileId: "cliproxy:default", modelId: "gpt-x", mode: "free", agentDir, setBy }))
          .ok,
      ).toBe(true);
      clearRuntimeAuthProfileStoreSnapshots();
      const loaded = loadAuthProfileStoreForAgent(agentDir);
      const view = accountOwnerBillingView(loaded, "cliproxy:default");
      expect(view?.default).toEqual({
        mode: "flat_rate",
        by: "agent",
        at: new Date(1700000000000).toISOString(),
        session: "agent:main:main",
        reason: "runs on subscriptions",
      });
      expect(view?.models["gpt-x"]).toMatchObject({ mode: "free", by: "agent", session: "agent:main:main" });

      // An agent's Not set leaves who cleared it; the operator's next choice drops the trace.
      expect(
        (
          await setAccountOwnerBilling({
            profileId: "cliproxy:default",
            mode: null,
            agentDir,
            setBy: { by: "agent", session: "agent:main:main", reason: "per use again" },
          })
        ).ok,
      ).toBe(true);
      clearRuntimeAuthProfileStoreSnapshots();
      let traced = accountOwnerBillingView(loadAuthProfileStoreForAgent(agentDir), "cliproxy:default");
      expect(traced?.default).toBeUndefined();
      expect(traced?.cleared).toMatchObject({ by: "agent", session: "agent:main:main", reason: "per use again" });
      expect(traced?.models["gpt-x"]?.mode).toBe("free");
      expect((await setAccountOwnerBilling({ profileId: "cliproxy:default", mode: "flat_rate", agentDir })).ok).toBe(
        true,
      );
      clearRuntimeAuthProfileStoreSnapshots();
      traced = accountOwnerBillingView(loadAuthProfileStoreForAgent(agentDir), "cliproxy:default");
      expect(traced?.cleared).toBeUndefined();

      // An agent's choice with no confirming session is refused, never stored as the operator's.
      const noSession = await setAccountOwnerBilling({
        profileId: "cliproxy:default",
        mode: "free",
        agentDir,
        setBy: { by: "agent", session: " " },
      });
      expect(noSession).toEqual({ ok: false, error: "invalid_setter" });
      clearRuntimeAuthProfileStoreSnapshots();
      expect(accountOwnerBillingView(loadAuthProfileStoreForAgent(agentDir), "cliproxy:default")?.default?.mode).toBe(
        "flat_rate",
      );
    } finally {
      if (prevSingle === undefined) {
        delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
      } else {
        process.env.PLAYER_ONE_AUTH_SINGLE_STORE = prevSingle;
      }
    }
  });

  it("rejects invalid model ids and prototype-pollution keys", async () => {
    const agentDir = makeAgentDir();
    const prevSingle = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    try {
      saveAuthProfileStore(
        {
          version: 1,
          profiles: { "cliproxy:default": { type: "api_key", provider: "cliproxy", key: "sk-cpa" } },
        },
        agentDir,
      );
      expect(
        await setModelOwnerBilling({ profileId: "cliproxy:default", modelId: "__proto__", mode: "free", agentDir }),
      ).toEqual({ ok: false, error: "invalid_model_id" });
      expect(
        await setModelOwnerBilling({ profileId: "cliproxy:default", modelId: "bad\u0000id", mode: "free", agentDir }),
      ).toEqual({ ok: false, error: "invalid_model_id" });
    } finally {
      if (prevSingle === undefined) {
        delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
      } else {
        process.env.PLAYER_ONE_AUTH_SINGLE_STORE = prevSingle;
      }
    }
  });

  it("clears ownerBilling on non-operator key replacement (clearOwnerBilling) and endpoint changes (P2-3)", async () => {
    const agentDir = makeAgentDir();
    const prevSingle = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    try {
      saveAuthProfileStore(
        {
          version: 1,
          profiles: {
            "1p-provider:default": { type: "api_key", provider: "1p-provider", key: "sk-v1" },
            "cliproxy:default": { type: "api_key", provider: "cliproxy", key: "sk-cpa" },
          },
        },
        agentDir,
      );
      await setAccountOwnerBilling({
        profileId: "1p-provider:default",
        mode: "flat_rate",
        agentDir,
        now: 1700000000000,
      });
      await setAccountOwnerBilling({ profileId: "cliproxy:default", mode: "free", agentDir, now: 1700000000000 });

      // Non-operator key replace passes clearOwnerBilling: true -> clears 1p-provider:default only.
      await upsertAuthProfileWithLockFull({
        profileId: "1p-provider:default",
        credential: { type: "api_key", provider: "1p-provider", key: "sk-v2" },
        agentDir,
        clearOwnerBilling: true,
      });
      clearRuntimeAuthProfileStoreSnapshots();
      let loaded = loadAuthProfileStoreForAgent(agentDir);
      expect(resolveStoredProfileOwnerBilling(loaded, "1p-provider:default").mode).toBe("not_set");
      expect(resolveStoredProfileOwnerBilling(loaded, "cliproxy:default").mode).toBe("free");

      // Non-operator endpoint change clears all profiles of cliproxy via clearProviderOwnerBilling.
      const cleared = await clearProviderOwnerBilling({ providerId: "cliproxy", agentDir });
      expect(cleared).toEqual(["cliproxy:default"]);
      clearRuntimeAuthProfileStoreSnapshots();
      loaded = loadAuthProfileStoreForAgent(agentDir);
      expect(resolveStoredProfileOwnerBilling(loaded, "cliproxy:default").mode).toBe("not_set");
      expect(loaded.ownerBilling).toBeUndefined();
    } finally {
      if (prevSingle === undefined) {
        delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
      } else {
        process.env.PLAYER_ONE_AUTH_SINGLE_STORE = prevSingle;
      }
    }
  });
});
