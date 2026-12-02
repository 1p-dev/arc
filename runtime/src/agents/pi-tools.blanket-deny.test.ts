process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { ensuredAuthProfileStoreLoadCount, saveAuthProfileStore } from "./auth-profiles/store.js";
import { createPlayerOneCodingTools } from "./pi-tools.js";

async function withTempDir<T>(prefix: string, run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    return await run(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

describe("createPlayerOneCodingTools blanket deny-all short-circuit", () => {
  it("returns [] without building player-one tools or loading auth stores for blanket deny-all agents", async () => {
    await withTempDir("pi-tools-deny-all-", async (dir) => {
      saveAuthProfileStore(
        {
          version: 1,
          profiles: { "openai:default": { type: "api_key", provider: "openai", key: "fixture-key" } }, // secret-scan-ok: inert fixture
        },
        dir,
      );
      // Matches mai's real passthrough policy shape: global wildcard allow + agent deny ["*"].
      const cfg: PlayerOneConfig = {
        tools: { allow: ["*", "group:plugins"], deny: ["canvas"] },
        agents: {
          list: [
            { id: "main" },
            { id: "passthrough", tools: { deny: ["*"] } },
          ],
        },
      };

      const loadsBefore = ensuredAuthProfileStoreLoadCount();
      const tools = createPlayerOneCodingTools({
        config: cfg,
        agentId: "passthrough",
        sessionKey: "agent:passthrough:openai:test",
        agentDir: dir,
        workspaceDir: dir,
      });
      const loadsDelta = ensuredAuthProfileStoreLoadCount() - loadsBefore;

      expect(tools).toEqual([]);
      expect(loadsDelta).toBe(0);
    });
  });

  it("still builds tools normally for an ordinary agent in the same config", async () => {
    await withTempDir("pi-tools-ordinary-", async (dir) => {
      saveAuthProfileStore({ version: 1, profiles: {} }, dir);
      const cfg: PlayerOneConfig = {
        tools: { allow: ["*", "group:plugins"] },
        agents: {
          list: [
            { id: "main" },
            { id: "passthrough", tools: { deny: ["*"] } },
          ],
        },
      };

      const tools = createPlayerOneCodingTools({
        config: cfg,
        agentId: "main",
        sessionKey: "agent:main:main",
        agentDir: dir,
        workspaceDir: dir,
      });
      expect(tools.length).toBeGreaterThan(0);
    });
  });
});
