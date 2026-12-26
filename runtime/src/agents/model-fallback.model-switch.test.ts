import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mutateSessionStoreEntry, updateSessionStoreEntry } from "../config/sessions/store.js";
import { resetLogger, setLoggerOverride } from "../logging/logger.js";
import { setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { createProject, setSessionProjectId } from "../projects/store.js";
import { saveAuthProfileStore } from "./auth-profiles/store.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { FailoverError } from "./failover-error.js";
import { type ModelFallbackRunOptions, runWithModelFallback } from "./model-fallback.js";
import { ModelSwitchRequest } from "./pi-embedded-runner/run/model-switch-seam.js";
import { resolveLiveSessionPoolId } from "./routing/live-session-pool.js";
import { writeAccountPool } from "./routing/pools-store.js";
import { makeModelFallbackCfg, resetModelFallbackFixture } from "./test-helpers/model-fallback-config-fixture.js";

/**
 * An agent's own mid-turn model switch (private-repo/1p/tasks/model-switch-mid-turn.md):
 * the runner raises a ModelSwitchRequest at a safe seam, and the walk runs the
 * target next, which resumes the turn. A target that cannot serve hands the
 * turn back to the model that switched.
 */
const FROM = { provider: "openai", model: "gpt-4.1-mini" };
const TO = { provider: "anthropic", model: "claude-opus-5-5" };
const ref = (m: { provider: string; model: string }) => `${m.provider}/${m.model}`;

type Call = { ref: string; options?: ModelFallbackRunOptions };

describe("runWithModelFallback: an agent's mid-turn model switch", () => {
  beforeEach(() => {
    setLoggerOverride({ level: "silent" });
  });
  afterEach(() => {
    setLoggerOverride(null);
    resetLogger();
  });

  it("runs the target next and returns its result, with no transition card", async () => {
    const cfg = makeModelFallbackCfg();
    const calls: Call[] = [];
    const run = vi.fn(async (provider: string, model: string, options?: ModelFallbackRunOptions) => {
      calls.push({ ref: `${provider}/${model}`, options });
      if (calls.length === 1) {
        throw new ModelSwitchRequest({ from: FROM, target: TO });
      }
      return "resumed";
    });

    const result = await runWithModelFallback({
      cfg,
      provider: FROM.provider,
      model: FROM.model,
      includeFallbackTransition: true,
      run,
    });

    expect(calls.map((c) => c.ref)).toEqual([ref(FROM), ref(TO)]);
    expect(result).toMatchObject({ result: "resumed", provider: TO.provider, model: TO.model });
    // The agent's choice, not a fault: no attempt row and no card.
    expect(result.attempts).toEqual([]);
    expect(calls[1]?.options?.fallbackTransition).toBeUndefined();
  });

  it("hands the turn back to the model that switched when the target fails", async () => {
    const cfg = makeModelFallbackCfg();
    const calls: Call[] = [];
    const run = vi.fn(async (provider: string, model: string, options?: ModelFallbackRunOptions) => {
      calls.push({ ref: `${provider}/${model}`, options });
      if (calls.length === 1) {
        throw new ModelSwitchRequest({ from: FROM, target: TO });
      }
      if (provider === TO.provider) {
        throw new FailoverError("No API key for anthropic", { reason: "auth", provider, model, status: 401 });
      }
      return "back on the old model";
    });

    const result = await runWithModelFallback({
      cfg,
      provider: FROM.provider,
      model: FROM.model,
      includeFallbackTransition: true,
      run,
    });

    expect(calls.map((c) => c.ref)).toEqual([ref(FROM), ref(TO), ref(FROM)]);
    expect(result).toMatchObject({ result: "back on the old model", provider: FROM.provider, model: FROM.model });
    // Each run knows whether a model is left behind it: the one that switched is behind the target.
    expect(calls.map((c) => c.options?.hasNextCandidate)).toEqual([undefined, true, undefined]);
    // The hop back is from the target, with its failure as the reason.
    expect(calls[2]?.options?.fallbackTransition).toMatchObject({
      fromProvider: TO.provider,
      fromModel: TO.model,
      toProvider: FROM.provider,
      toModel: FROM.model,
    });
  });

  describe("in a chat whose default names an account that isn't first in its pool", () => {
    const PAY_PER_USE = "openai:pay-per-use";
    const NAMED = "openai:named";
    const OTHER = "anthropic:other";
    const NEW_POOL = "openai:new-pool";
    let agentDir = "";
    let cfg: ReturnType<typeof makeModelFallbackCfg>;

    beforeEach(() => {
      // It opens a routing store of its own, which the pools below are written to.
      cfg = makeModelFallbackCfg();
      agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "model-switch-accounts-"));
      const ids = [PAY_PER_USE, NAMED, OTHER, NEW_POOL];
      const each = <T>(value: T): Record<string, T> => Object.fromEntries(ids.map((id) => [id, value]));
      saveAuthProfileStore(
        {
          version: 1,
          profiles: Object.fromEntries(
            ids.map((id) => [id, { type: "api_key", provider: id.split(":")[0], key: `test-${id}` }]), // secret-scan-ok
          ),
          accountPlace: each("routable"),
          arcUse: each({ allowed: true, by: "operator", at: "2026-12-12T12:00:00Z" }),
        } as AuthProfileStore,
        agentDir,
      );
      for (const [id, accountOrder] of [
        ["first", [PAY_PER_USE, NAMED, OTHER]],
        ["second", [NEW_POOL, OTHER]],
      ] as const) {
        writeAccountPool({
          id,
          name: id,
          isDefault: false,
          accountOrder: [...accountOrder],
          strategy: { kind: "inherit" },
        });
      }
    });

    afterEach(() => {
      resetModelFallbackFixture();
      fs.rmSync(agentDir, { recursive: true, force: true });
    });

    /** What each run was told: its model, its accounts in order. Every step but the last switches or reaches a limit. */
    async function walk(steps: Array<{ to?: typeof FROM; pool?: string }>) {
      let poolId = "first";
      const asked: Array<{ ref: string; accounts?: readonly string[]; inOrder?: true }> = [];
      await runWithModelFallback({
        cfg,
        ...FROM,
        agentDir,
        poolId,
        primaryAllowedProfileIds: [NAMED, PAY_PER_USE],
        primaryAllowedInOrder: true,
        primaryRouteProfileId: NAMED,
        fallbacksOverride: [],
        includeFallbackTransition: true,
        resolvePoolId: () => poolId,
        run: async (provider, model, options) => {
          const step = steps[asked.length];
          asked.push({
            ref: `${provider}/${model}`,
            accounts: options?.allowedProfileIds,
            inOrder: options?.allowedInOrder,
          });
          if (!step) {
            return "answered";
          }
          poolId = step.pool ?? poolId;
          if (step.to) {
            throw new ModelSwitchRequest({ from: { provider, model }, target: step.to });
          }
          throw new FailoverError("rate limited", { provider, model, reason: "rate_limit", status: 429 });
        },
      });
      return asked;
    }

    const named = { ref: ref(FROM), accounts: [NAMED, PAY_PER_USE], inOrder: true };
    const other = { ref: ref(TO), accounts: undefined, inOrder: undefined };
    const chosenByPool = { ref: ref(FROM), accounts: undefined, inOrder: undefined };

    it("asks the named account first on the way back after a limit", async () => {
      expect(await walk([{ to: TO }, {}])).toEqual([named, other, named]);
    });

    it("asks it first when the agent changes only its effort", async () => {
      expect(await walk([{ to: FROM }])).toEqual([named, named]);
    });

    it("asks it first when the agent itself switches back", async () => {
      expect(await walk([{ to: TO }, { to: FROM }])).toEqual([named, other, named]);
    });

    it("leaves the way back to the new pool when the pool changed with the switch, or with a later one", async () => {
      expect(await walk([{ to: TO, pool: "second" }, {}])).toEqual([named, other, chosenByPool]);
      expect(await walk([{ to: TO }, { to: TO, pool: "second" }, {}, {}])).toEqual([
        named,
        other,
        other,
        other,
        chosenByPool,
      ]);
    });
  });

  it("refreshes the active pool on ModelSwitchRequest after mid-turn assign_pool so the continuation runs on the new model without falling back (T-1212)", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "model-switch-pool-refresh-"));
    try {
      const agentDir = path.join(tmpDir, "agent");
      fs.mkdirSync(agentDir, { recursive: true });
      const storePath = path.join(tmpDir, "sessions.json");
      const cfg = makeModelFallbackCfg();

      const codexAccount = "openai-codex:via:cliproxy:a6";
      const g1OpusAccount = "anthropic:via:cliproxy:a8";
      const authStore: AuthProfileStore = {
        version: 1,
        profiles: {
          [codexAccount]: {
            type: "oauth",
            provider: "openai-codex",
            access: "test-codex-access", // secret-scan-ok: inert test fixture
            refresh: "test-codex-refresh", // secret-scan-ok: inert test fixture
            expires: Date.now() + 3_600_000,
          },
          [g1OpusAccount]: {
            type: "api_key",
            provider: "anthropic",
            key: "test-anthropic-key", // secret-scan-ok: inert test fixture
          },
        },
        accountPlace: {
          [codexAccount]: "routable",
          [g1OpusAccount]: "routable",
        },
        arcUse: {
          [codexAccount]: { allowed: true, by: "operator", at: "2026-12-12T12:00:00Z" },
          [g1OpusAccount]: { allowed: true, by: "operator", at: "2026-12-12T12:00:00Z" },
        },
      };
      saveAuthProfileStore(authStore, agentDir);

      writeAccountPool({
        id: "codex-pool",
        name: "Codex Pool",
        isDefault: false,
        accountOrder: [codexAccount],
        strategy: { kind: "inherit" },
      });
      writeAccountPool({
        id: "g1",
        name: "G1",
        isDefault: false,
        accountOrder: [g1OpusAccount, codexAccount],
        strategy: { kind: "inherit" },
      });

      const sessionKey = "agent:main:aa:1ce1465d-4afe-4501-a631-56dca4534db7";
      await mutateSessionStoreEntry({
        storePath,
        sessionKey,
        mutate: () => ({
          sessionId: "16ff7ec2-76d0-41c8-88c3-9009e61c8389",
          updatedAt: Date.now(),
          poolId: "codex-pool",
          poolAssignedBy: "operator",
        }),
      });

      const sol = { provider: "openai-codex", model: "gpt-6.2-sol" };
      const opus = { provider: "anthropic", model: "claude-opus-5-5" };
      const calls: Call[] = [];

      const result = await runWithModelFallback({
        cfg,
        provider: sol.provider,
        model: sol.model,
        agentDir,
        poolId: "codex-pool",
        namedProfileId: codexAccount,
        includeFallbackTransition: true,
        resolvePoolId: () =>
          resolveLiveSessionPoolId({
            storePath,
            sessionKey,
            agentId: "main",
            fallbackPoolId: "codex-pool",
          }),
        run: async (provider, model, options) => {
          calls.push({ ref: `${provider}/${model}`, options });
          if (calls.length === 1) {
            // Mid-turn routing(action="assign_pool", scope="session", poolId="g1") followed by models(action="switch").
            await updateSessionStoreEntry({
              storePath,
              sessionKey,
              update: async () => ({
                poolId: "g1",
                poolAssignedBy: "operator",
                updatedAt: Date.now(),
              }),
            });
            throw new ModelSwitchRequest({ from: sol, target: opus });
          }
          return "continued on opus in g1";
        },
      });

      expect(calls.map((c) => c.ref)).toEqual(["openai-codex/gpt-6.2-sol", "anthropic/claude-opus-5-5"]);
      expect(calls[1]?.options?.poolId).toBe("g1");
      expect(calls[1]?.options?.fallbackTransition).toBeUndefined();
      expect(result).toMatchObject({
        result: "continued on opus in g1",
        provider: "anthropic",
        model: "claude-opus-5-5",
      });
      expect(result.attempts).toEqual([]);

      // Without a pool change, switching to Opus while still fenced in codex-pool remains blocked and falls back to Sol.
      await updateSessionStoreEntry({
        storePath,
        sessionKey,
        update: async () => ({
          poolId: "codex-pool",
          poolAssignedBy: "operator",
          updatedAt: Date.now(),
        }),
      });
      const fencedCalls: Call[] = [];
      const fencedResult = await runWithModelFallback({
        cfg,
        provider: sol.provider,
        model: sol.model,
        agentDir,
        poolId: "codex-pool",
        includeFallbackTransition: true,
        resolvePoolId: () =>
          resolveLiveSessionPoolId({
            storePath,
            sessionKey,
            agentId: "main",
            fallbackPoolId: "codex-pool",
          }),
        run: async (provider, model, options) => {
          fencedCalls.push({ ref: `${provider}/${model}`, options });
          if (fencedCalls.length === 1) {
            throw new ModelSwitchRequest({ from: sol, target: opus });
          }
          return "fenced back on sol";
        },
      });
      expect(fencedCalls.map((c) => c.ref)).toEqual(["openai-codex/gpt-6.2-sol", "openai-codex/gpt-6.2-sol"]);
      expect(fencedCalls[1]?.options?.fallbackTransition).toMatchObject({
        fromProvider: "anthropic",
        fromModel: "claude-opus-5-5",
        toProvider: "openai-codex",
        toModel: "gpt-6.2-sol",
      });
      expect(fencedResult.model).toBe("gpt-6.2-sol");

      // Clearing stale namedProfileId on a pool change (B3): a kept-out ("only when picked") account named
      // before the pool change must NOT bypass not_routable in the new pool after assign_pool + switch.
      const keptOutOpus = "anthropic:via:cliproxy:kept-out";
      const b3Store: AuthProfileStore = {
        ...authStore,
        profiles: {
          ...authStore.profiles,
          [keptOutOpus]: {
            type: "api_key",
            provider: "anthropic",
            key: "test-kept-out-key", // secret-scan-ok: inert test fixture
          },
        },
        accountPlace: {
          [codexAccount]: "routable",
          [keptOutOpus]: "not_routable",
        },
        arcUse: {
          [codexAccount]: { allowed: true, by: "operator", at: "2026-12-12T12:00:00Z" },
          [keptOutOpus]: { allowed: true, by: "operator", at: "2026-12-12T12:00:00Z" },
        },
      };
      saveAuthProfileStore(b3Store, agentDir);
      writeAccountPool({
        id: "g1-kept-out",
        name: "G1 Kept Out",
        isDefault: false,
        accountOrder: [keptOutOpus, codexAccount],
        strategy: { kind: "inherit" },
      });
      await updateSessionStoreEntry({
        storePath,
        sessionKey,
        update: async () => ({
          poolId: "codex-pool",
          poolAssignedBy: "operator",
          updatedAt: Date.now(),
        }),
      });
      const b3Calls: Call[] = [];
      const b3Result = await runWithModelFallback({
        cfg,
        provider: sol.provider,
        model: sol.model,
        agentDir,
        poolId: "codex-pool",
        namedProfileId: keptOutOpus,
        includeFallbackTransition: true,
        resolvePoolId: () =>
          resolveLiveSessionPoolId({
            storePath,
            sessionKey,
            agentId: "main",
            fallbackPoolId: "codex-pool",
          }),
        run: async (provider, model, options) => {
          b3Calls.push({ ref: `${provider}/${model}`, options });
          if (b3Calls.length === 1) {
            await updateSessionStoreEntry({
              storePath,
              sessionKey,
              update: async () => ({
                poolId: "g1-kept-out",
                poolAssignedBy: "operator",
                updatedAt: Date.now(),
              }),
            });
            throw new ModelSwitchRequest({ from: sol, target: opus });
          }
          return "fell back because stale namedProfileId was cleared";
        },
      });
      // Opus is skipped (keptOutOpus is not_routable and no longer named after pool change); turn falls back to Sol.
      expect(b3Calls.map((c) => c.ref)).toEqual(["openai-codex/gpt-6.2-sol", "openai-codex/gpt-6.2-sol"]);
      expect(b3Calls[1]?.options?.poolId).toBe("g1-kept-out");
      expect(b3Result.model).toBe("gpt-6.2-sol");

      // No Default Pool row (P3): when account_pools holds named pools without a "default" row, turn-start
      // poolId is undefined while resolveLiveSessionPoolId returns "default". A switch with NO pool change
      // must treat undefined and "default" as the same pool, preserving activeNamedProfileId and leaving
      // options.poolId unset.
      await updateSessionStoreEntry({
        storePath,
        sessionKey,
        update: async () => ({
          poolId: undefined,
          poolAssignedBy: undefined,
          updatedAt: Date.now(),
        }),
      });
      const noDefaultCalls: Call[] = [];
      const noDefaultResult = await runWithModelFallback({
        cfg,
        provider: sol.provider,
        model: sol.model,
        agentDir,
        poolId: undefined,
        namedProfileId: keptOutOpus,
        includeFallbackTransition: true,
        resolvePoolId: () =>
          resolveLiveSessionPoolId({
            storePath,
            sessionKey,
            agentId: "main",
            fallbackPoolId: undefined,
          }),
        run: async (provider, model, options) => {
          noDefaultCalls.push({ ref: `${provider}/${model}`, options });
          if (noDefaultCalls.length === 1) {
            throw new ModelSwitchRequest({ from: sol, target: opus });
          }
          return "preserved named pin without default row";
        },
      });
      expect(noDefaultCalls.map((c) => c.ref)).toEqual(["openai-codex/gpt-6.2-sol", "anthropic/claude-opus-5-5"]);
      expect(noDefaultCalls[1]?.options?.poolId).toBeUndefined();
      expect(noDefaultCalls[1]?.options?.fallbackTransition).toBeUndefined();
      expect(noDefaultResult).toMatchObject({
        result: "preserved named pin without default row",
        provider: "anthropic",
        model: "claude-opus-5-5",
      });
    } finally {
      resetModelFallbackFixture();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it.each([
    {
      project: "allows the pool, so the turn goes on in it",
      allowedPools: ["codex-pool", "g1"],
      next: { ref: "anthropic/claude-opus-5-5", poolId: "g1" },
    },
    {
      project: "doesn't allow the pool, so the turn stays in the project's pool",
      allowedPools: ["codex-pool"],
      next: { ref: "openai-codex/gpt-6.2-sol", poolId: undefined },
    },
  ])("reads an agent's own pool pick again mid-turn: the project $project", async ({ allowedPools, next }) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "model-switch-agent-pool-pick-"));
    try {
      setPlayerOneDbPathForTests(path.join(tmpDir, "1p.db"));
      const agentDir = path.join(tmpDir, "agent");
      fs.mkdirSync(agentDir, { recursive: true });
      const storePath = path.join(tmpDir, "sessions.json");
      const cfg = makeModelFallbackCfg();

      const codexAccount = "openai-codex:via:cliproxy:a6";
      const opusAccount = "anthropic:via:cliproxy:a8";
      const authStore: AuthProfileStore = {
        version: 1,
        profiles: {
          [codexAccount]: {
            type: "oauth",
            provider: "openai-codex",
            access: "test-codex-access", // secret-scan-ok: inert test fixture
            refresh: "test-codex-refresh", // secret-scan-ok: inert test fixture
            expires: Date.now() + 3_600_000,
          },
          [opusAccount]: {
            type: "api_key",
            provider: "anthropic",
            key: "test-anthropic-key", // secret-scan-ok: inert test fixture
          },
        },
        accountPlace: { [codexAccount]: "routable", [opusAccount]: "routable" },
        arcUse: {
          [codexAccount]: { allowed: true, by: "operator", at: "2026-12-12T12:00:00Z" },
          [opusAccount]: { allowed: true, by: "operator", at: "2026-12-12T12:00:00Z" },
        },
      };
      saveAuthProfileStore(authStore, agentDir);
      writeAccountPool({
        id: "codex-pool",
        name: "Codex Pool",
        isDefault: false,
        accountOrder: [codexAccount],
        strategy: { kind: "inherit" },
      });
      writeAccountPool({
        id: "g1",
        name: "G1",
        isDefault: false,
        accountOrder: [opusAccount, codexAccount],
        strategy: { kind: "inherit" },
      });

      const sessionKey = "agent:main:aa:5b0c7d52-6a1e-4f0b-9d7c-2f4f6f3f8a11";
      setSessionProjectId(sessionKey, createProject({ name: "Pool Pick Project", allowedPools }).id);
      await mutateSessionStoreEntry({
        storePath,
        sessionKey,
        mutate: () => ({
          sessionId: "0d9f2f0e-8a55-4c1c-9a53-6f1f1f0f7b22",
          updatedAt: Date.now(),
          poolId: "codex-pool",
          poolAssignedBy: "operator",
        }),
      });

      const sol = { provider: "openai-codex", model: "gpt-6.2-sol" };
      const opus = { provider: "anthropic", model: "claude-opus-5-5" };
      const calls: Call[] = [];
      const result = await runWithModelFallback({
        cfg,
        provider: sol.provider,
        model: sol.model,
        agentDir,
        poolId: "codex-pool",
        resolvePoolId: () =>
          resolveLiveSessionPoolId({ storePath, sessionKey, agentId: "main", fallbackPoolId: "codex-pool" }),
        run: async (provider, model, options) => {
          calls.push({ ref: `${provider}/${model}`, options });
          if (calls.length === 1) {
            await updateSessionStoreEntry({
              storePath,
              sessionKey,
              update: async () => ({ poolId: "g1", poolAssignedBy: "agent", updatedAt: Date.now() }),
            });
            throw new ModelSwitchRequest({ from: sol, target: opus });
          }
          return "continued";
        },
      });

      expect(calls.map((c) => c.ref)).toEqual([ref(sol), next.ref]);
      expect(calls[1]?.options?.poolId).toBe(next.poolId);
      expect(result.result).toBe("continued");
      expect(ref(result)).toBe(next.ref);
    } finally {
      resetModelFallbackFixture();
      setPlayerOneDbPathForTests(null);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
