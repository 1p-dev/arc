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
import { withStateDirEnv } from "../../test-helpers/state-dir-env.js";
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
        isNewSession: false,
      });

      expect(resolved).toBe("zai:work");
      expect(sessionEntry.authProfileOverride).toBe("zai:work");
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
            isNewSession: true,
          }),
        );
        expect(sessionEntry.authProfileOverrideSource).toBe("auto");
      }

      expect(new Set(placed)).toEqual(new Set(ids));
    });
  });
});
