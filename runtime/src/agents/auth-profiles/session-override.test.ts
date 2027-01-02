// The auth single-store auto-detects ON from the dev box's real
// ~/.1p auth-profiles.json, so a test using a temp agentDir silently
// reads and writes the canonical HOME store: seeded profiles never resolve and
// the real store accumulates leaks. The decision is memoised per process, so
// this must run before the first path resolution -- module scope, above the
// imports.
process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions.js";
import { buildRepinNoticePayload } from "../../sessions/repin-notice-delivery.js";
import { withStateDirEnv } from "../../test-helpers/state-dir-env.js";
import { UNREADABLE_ACCOUNT_POOL_ID } from "../routing/pools-store.js";
import { resolveSessionAuthProfileOverride } from "./session-override.js";

async function writeAuthStore(agentDir: string) {
  const authPath = path.join(agentDir, "auth-profiles.json");
  const payload = {
    version: 1,
    profiles: {
      "zai:work": { type: "api_key", provider: "zai", key: "sk-test" },
    },
    order: {
      zai: ["zai:work"],
    },
  };
  await fs.writeFile(authPath, JSON.stringify(payload), "utf-8");
}

describe("resolveSessionAuthProfileOverride", () => {
  it("keeps user override when provider alias differs", async () => {
    await withStateDirEnv("player-one-auth-", async ({ stateDir }) => {
      const agentDir = path.join(stateDir, "agent");
      await fs.mkdir(agentDir, { recursive: true });
      await writeAuthStore(agentDir);

      const sessionEntry: SessionEntry = {
        sessionId: "s1",
        updatedAt: Date.now(),
        authProfileOverride: "zai:work",
        authProfileOverrideSource: "user",
      };
      const sessionStore = { "agent:main:main": sessionEntry };

      const resolved = await resolveSessionAuthProfileOverride({
        cfg: {} as PlayerOneConfig,
        provider: "z.ai",
        agentDir,
        sessionEntry,
        sessionStore,
        sessionKey: "agent:main:main",
        storePath: undefined,
      });

      expect(resolved).toBe("zai:work");
      expect(sessionEntry.authProfileOverride).toBe("zai:work");
    });
  });
});

describe("a chat whose account can no longer be used", () => {
  it.each([
    { source: "user" as const, what: "is told once when a person picked it", told: true },
    { source: "auto" as const, what: "isn't told when Arc placed it", told: false },
  ])("$what", async ({ source, told }) => {
    await withStateDirEnv("player-one-auth-", async ({ stateDir }) => {
      const agentDir = path.join(stateDir, "agent");
      await fs.mkdir(agentDir, { recursive: true });
      await writeAuthStore(agentDir);
      const sessionEntry: SessionEntry = {
        sessionId: "s-cleared",
        updatedAt: 1,
        authProfileOverride: "zai:gone",
        authProfileOverrideSource: source,
      };
      const resolve = () =>
        resolveSessionAuthProfileOverride({
          cfg: {} as PlayerOneConfig,
          provider: "zai",
          modelId: "glm-5",
          agentDir,
          sessionEntry,
          sessionStore: { "agent:main:main": sessionEntry },
          sessionKey: "agent:main:main",
        });

      expect(await resolve()).toBe("zai:work");
      expect(sessionEntry.authProfileOverrideSource).toBe("auto");
      expect(sessionEntry.fastModeFor?.accounts).toEqual(["zai:gone"]);
      const notice = sessionEntry.repinNotice;
      if (!told) {
        expect(notice).toBeUndefined();
        return;
      }
      expect(notice).toMatchObject({ oldModel: "zai/glm-5", newModel: "zai/glm-5", accountOnly: true });
      expect(buildRepinNoticePayload({ entry: sessionEntry })?.text).toBe(
        "The account picked for this chat can't be used for it any more, so Arc now chooses the account.",
      );
      await resolve();
      expect(sessionEntry.repinNotice).toBe(notice);
    });
  });
});

describe("a chat put on the first account in the order", () => {
  it("keeps its fast mode for the account it lost", async () => {
    await withStateDirEnv("player-one-auth-", async ({ stateDir }) => {
      const agentDir = path.join(stateDir, "agent");
      await fs.mkdir(agentDir, { recursive: true });
      await writeAuthStore(agentDir);
      const sessionEntry: SessionEntry = {
        sessionId: "s-alias",
        updatedAt: 1,
        authProfileOverride: "zai:gone",
        authProfileOverrideSource: "auto",
        fastMode: true,
        fastModeCostShown: true,
      };
      // The placer writes no account stored under another spelling of the provider.
      const resolved = await resolveSessionAuthProfileOverride({
        cfg: {} as PlayerOneConfig,
        provider: "z.ai",
        agentDir,
        sessionEntry,
        sessionStore: { "agent:main:main": sessionEntry },
        sessionKey: "agent:main:main",
      });
      expect(resolved).toBe("zai:work");
      expect(sessionEntry.fastModeFor?.accounts).toEqual(["zai:gone"]);
    });
  });
});

describe("a new chat's account comes from the placer", () => {
  it("spreads new sessions across the accounts instead of piling them on the first", async () => {
    await withStateDirEnv("player-one-auth-", async ({ stateDir }) => {
      const agentDir = path.join(stateDir, "agent");
      await fs.mkdir(agentDir, { recursive: true });
      const ids = ["anthropic:d2", "anthropic:d4", "anthropic:d1"];
      const expires = Date.now() + 60 * 60 * 1000;
      await fs.writeFile(
        path.join(agentDir, "auth-profiles.json"),
        JSON.stringify({
          version: 1,
          profiles: Object.fromEntries(
            ids.map((id) => [
              id,
              { type: "oauth", provider: "anthropic", access: `at-${id}`, refresh: `rt-${id}`, expires },
            ]),
          ),
          order: { anthropic: ids },
        }),
        "utf-8",
      );

      const placed: Array<string | undefined> = [];
      for (const n of [1, 2, 3]) {
        const sessionKey = `agent:main:chat:${n}`;
        const sessionEntry: SessionEntry = { sessionId: `s${n}`, updatedAt: Date.now() };
        placed.push(
          await resolveSessionAuthProfileOverride({
            cfg: {} as PlayerOneConfig,
            provider: "anthropic",
            agentDir,
            sessionEntry,
            sessionStore: { [sessionKey]: sessionEntry },
            sessionKey,
            storePath: undefined,
          }),
        );
        expect(sessionEntry.authProfileOverrideSource).toBe("auto");
      }

      expect(new Set(placed)).toEqual(new Set(ids));
    });
  });
});

describe("a new chat's account while the first in the order rests after a provider overload", () => {
  // The placer writes no account stored under another spelling of the provider; the order's own first is taken then.
  it.each(["anthropic", "Anthropic"])("is the next one, asked for %s", async (provider) => {
    const { clearRestingAccountsForTests, noteAccountResting } = await import("./account-rest.js");
    await withStateDirEnv("player-one-auth-", async ({ stateDir }) => {
      const agentDir = path.join(stateDir, "agent");
      await fs.mkdir(agentDir, { recursive: true });
      const ids = ["anthropic:d2", "anthropic:d4"];
      const expires = Date.now() + 60 * 60 * 1000;
      await fs.writeFile(
        path.join(agentDir, "auth-profiles.json"),
        JSON.stringify({
          version: 1,
          profiles: Object.fromEntries(
            ids.map((id) => [
              id,
              { type: "oauth", provider: "anthropic", access: `at-${id}`, refresh: `rt-${id}`, expires },
            ]),
          ),
          order: { anthropic: ids },
        }),
        "utf-8",
      );
      const modelId = "claude-opus-5-5";
      const sessionKey = "agent:main:chat:1";
      const sessionEntry: SessionEntry = { sessionId: "s1", updatedAt: Date.now() };
      noteAccountResting({ profileId: "anthropic:d2", modelId, until: Date.now() + 60_000 });
      try {
        await resolveSessionAuthProfileOverride({
          cfg: { auth: { placement: { strategy: "fill" } } } as PlayerOneConfig,
          provider,
          modelId,
          agentDir,
          sessionEntry,
          sessionStore: { [sessionKey]: sessionEntry },
          sessionKey,
          storePath: undefined,
        });
      } finally {
        clearRestingAccountsForTests();
      }
      expect(sessionEntry).toMatchObject({
        authProfileOverride: "anthropic:d4",
        authProfileOverrideSource: "auto",
      });
    });
  });
});

// Cause A of the operator chat's cache break (25 Nov 2026): the chat path moved a
// session to the next account after each compaction, the agent path did not, so
// a chat whose turns came by both paths changed account mid-chat and read
// nothing from the new account's cache.
describe("a chat keeps its account for life", () => {
  const ids = ["anthropic:d3", "anthropic:d2", "anthropic:d1"];

  async function writeAnthropicStore(agentDir: string, usageStats: Record<string, unknown> = {}) {
    const expires = Date.now() + 60 * 60 * 1000;
    await fs.writeFile(
      path.join(agentDir, "auth-profiles.json"),
      JSON.stringify({
        version: 1,
        profiles: Object.fromEntries(
          ids.map((id) => [
            id,
            { type: "oauth", provider: "anthropic", access: `at-${id}`, refresh: `rt-${id}`, expires },
          ]),
        ),
        order: { anthropic: ids },
        usageStats,
      }),
      "utf-8",
    );
  }

  async function resolveFor(agentDir: string, sessionEntry: SessionEntry, cfg: PlayerOneConfig = {}) {
    const sessionKey = "agent:main:aa:chat";
    return resolveSessionAuthProfileOverride({
      cfg,
      provider: "anthropic",
      agentDir,
      sessionEntry,
      sessionStore: { [sessionKey]: sessionEntry },
      sessionKey,
      storePath: undefined,
    });
  }

  describe("with an account the owner keeps back", () => {
    const [reserve, ...others] = ids;
    const cfg: PlayerOneConfig = { auth: { placement: { strategy: "reserve", reserve } } };
    const cooled = { usageCooldownUntil: Date.now() + 60 * 60 * 1000, usageCooldownReason: "5h-limit" };
    const chatOn = async (usageStats: Record<string, unknown>, row: Partial<SessionEntry> = {}) =>
      await withStateDirEnv("player-one-auth-", async ({ stateDir }) => {
        const agentDir = path.join(stateDir, "agent");
        await fs.mkdir(agentDir, { recursive: true });
        await writeAnthropicStore(agentDir, usageStats);
        return await resolveFor(agentDir, { sessionId: "s1", updatedAt: Date.now(), ...row }, cfg);
      });

    it("starts new chats on the others while they have room", async () => {
      for (let chat = 0; chat < 4; chat += 1) {
        expect(others).toContain(await chatOn({}));
      }
    });

    it("starts a new chat on it once the others are at their limit", async () => {
      expect(await chatOn(Object.fromEntries(others.map((id) => [id, cooled])))).toBe(reserve);
    });

    it("leaves a chat that is on it there", async () => {
      expect(await chatOn({}, { authProfileOverride: reserve, authProfileOverrideSource: "auto" })).toBe(reserve);
    });
  });

  it("stays on its account after a compaction", async () => {
    await withStateDirEnv("player-one-auth-", async ({ stateDir }) => {
      const agentDir = path.join(stateDir, "agent");
      await fs.mkdir(agentDir, { recursive: true });
      await writeAnthropicStore(agentDir);
      const sessionEntry: SessionEntry = {
        sessionId: "s1",
        updatedAt: Date.now(),
        authProfileOverride: "anthropic:d1",
        authProfileOverrideSource: "auto",
        authProfileOverrideCompactionCount: 3,
        compactionCount: 4,
      };

      expect(await resolveFor(agentDir, sessionEntry)).toBe("anthropic:d1");
      expect(sessionEntry).toMatchObject({ authProfileOverride: "anthropic:d1", authProfileOverrideSource: "auto" });
    });
  });

  // Pins what an account removal relies on: the session's own record of a removed account is not cleaned at removal,
  // its next turn re-places it.
  it("moves on its next turn when its auto account was removed", async () => {
    await withStateDirEnv("player-one-auth-", async ({ stateDir }) => {
      const agentDir = path.join(stateDir, "agent");
      await fs.mkdir(agentDir, { recursive: true });
      await writeAnthropicStore(agentDir);
      const sessionEntry: SessionEntry = {
        sessionId: "s1",
        updatedAt: Date.now(),
        authProfileOverride: "anthropic:removed",
        authProfileOverrideSource: "auto",
        authProfileOverrideCompactionCount: 0,
        compactionCount: 0,
      };

      const moved = await resolveFor(agentDir, sessionEntry);
      expect(ids).toContain(moved);
      expect(sessionEntry).toMatchObject({ authProfileOverride: moved, authProfileOverrideSource: "auto" });
    });
  });

  it("moves when its account is at a usage limit, and only then", async () => {
    await withStateDirEnv("player-one-auth-", async ({ stateDir }) => {
      const agentDir = path.join(stateDir, "agent");
      await fs.mkdir(agentDir, { recursive: true });
      await writeAnthropicStore(agentDir, {
        "anthropic:d1": { usageCooldownUntil: Date.now() + 60 * 60 * 1000, usageCooldownReason: "5h-limit" },
      });
      const sessionEntry: SessionEntry = {
        sessionId: "s1",
        updatedAt: Date.now(),
        authProfileOverride: "anthropic:d1",
        authProfileOverrideSource: "auto",
        authProfileOverrideCompactionCount: 0,
        compactionCount: 0,
      };

      const moved = await resolveFor(agentDir, sessionEntry);
      expect(moved).not.toBe("anthropic:d1");
      expect(ids).toContain(moved);
      expect(sessionEntry).toMatchObject({ authProfileOverride: moved, authProfileOverrideSource: "auto" });
    });
  });

  it("moves off an auto account whose per-model cooldown is active when modelId is provided (T-1213)", async () => {
    await withStateDirEnv("player-one-auth-", async ({ stateDir }) => {
      const agentDir = path.join(stateDir, "agent");
      await fs.mkdir(agentDir, { recursive: true });
      await writeAnthropicStore(agentDir, {
        "anthropic:d1": {
          modelCooldowns: {
            "claude-opus-5-5": { until: Date.now() + 60 * 60 * 1000, reason: "account_model_cooldown" },
          },
        },
      });
      const sessionEntry: SessionEntry = {
        sessionId: "s1",
        updatedAt: Date.now(),
        authProfileOverride: "anthropic:d1",
        authProfileOverrideSource: "auto",
        authProfileOverrideCompactionCount: 0,
        compactionCount: 0,
      };

      const moved = await resolveSessionAuthProfileOverride({
        cfg: { auth: { order: { anthropic: [...ids] } } },
        provider: "anthropic",
        modelId: "claude-opus-5-5",
        agentDir,
        sessionEntry,
        sessionStore: { "agent:main:main": sessionEntry },
        sessionKey: "agent:main:main",
      });
      expect(moved).not.toBe("anthropic:d1");
      expect(ids).toContain(moved);
      expect(sessionEntry).toMatchObject({ authProfileOverride: moved, authProfileOverrideSource: "auto" });
    });
  });

  it("keeps a user-named virtual account pin intact when modelId is not in its servedModels (T-1213)", async () => {
    await withStateDirEnv("player-one-auth-", async ({ stateDir }) => {
      const agentDir = path.join(stateDir, "agent");
      await fs.mkdir(agentDir, { recursive: true });
      const authPath = path.join(agentDir, "auth-profiles.json");
      await fs.writeFile(
        authPath,
        JSON.stringify({
          version: 1,
          profiles: {
            "anthropic:via:cliproxy:a8": {
              type: "api_key",
              provider: "anthropic",
              key: "vault:cliproxy",
              via: { adapter: "cliproxy", connectionProfileId: "cliproxy:default", remoteAccountId: "a8" },
              servedModels: ["claude-sonnet-5-5"],
            },
            "anthropic:default": {
              type: "oauth",
              provider: "anthropic",
              access: "at-d1",
              refresh: "rt-d1",
              expires: Date.now() + 60 * 60 * 1000,
            },
          },
        }),
      );
      const sessionEntry: SessionEntry = {
        sessionId: "s1",
        updatedAt: Date.now(),
        authProfileOverride: "anthropic:via:cliproxy:a8",
        authProfileOverrideSource: "user",
      };

      const resolved = await resolveSessionAuthProfileOverride({
        cfg: { auth: { order: { anthropic: ["anthropic:via:cliproxy:a8", "anthropic:default"] } } },
        provider: "anthropic",
        modelId: "claude-opus-5-5",
        agentDir,
        sessionEntry,
        sessionStore: { "agent:main:main": sessionEntry },
        sessionKey: "agent:main:main",
      });
      expect(resolved).toBe("anthropic:via:cliproxy:a8");
      expect(sessionEntry).toMatchObject({
        authProfileOverride: "anthropic:via:cliproxy:a8",
        authProfileOverrideSource: "user",
      });
    });
  });

  it("leaves the chat's chosen account in place when the turn stopped on no pool at all", async () => {
    await withStateDirEnv("player-one-auth-", async ({ stateDir }) => {
      const agentDir = path.join(stateDir, "agent");
      await fs.mkdir(agentDir, { recursive: true });
      await writeAuthStore(agentDir);

      const sessionEntry: SessionEntry = {
        sessionId: "s1",
        updatedAt: Date.now(),
        authProfileOverride: "zai:work",
        authProfileOverrideSource: "user",
      };
      const sessionStore = { "agent:main:main": sessionEntry };

      await resolveSessionAuthProfileOverride({
        cfg: {} as PlayerOneConfig,
        provider: "zai",
        agentDir,
        sessionEntry,
        sessionStore,
        sessionKey: "agent:main:main",
        storePath: undefined,
        // An older child chat whose inherited pool couldn't be confirmed pays from nothing this turn.
        poolId: UNREADABLE_ACCOUNT_POOL_ID,
      });

      expect(sessionEntry.authProfileOverride).toBe("zai:work");
    });
  });
});
