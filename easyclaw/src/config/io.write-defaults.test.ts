import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { clearConfigCache, loadConfig, readConfigFileSnapshotForWrite, writeConfigFile } from "./config.js";
import { withTempHome } from "./home-env.test-harness.js";
import {
  activateSecretsRuntimeSnapshot,
  clearSecretsRuntimeSnapshot,
  prepareSecretsRuntimeSnapshot,
} from "../secrets/runtime.js";

/**
 * openclaw.json should hold what the operator set, and nothing else. Runtime
 * defaults belong to load time, not to the file (#6070).
 *
 * The writer used to persist the validator's output, and Zod materialises every
 * schema-level `.default()` during parse -- so ordinary writes decorated the
 * file with fields nobody chose. Live consequence: a default changed in a later
 * release never reaches a config a gateway has written, because the old value
 * is sitting there looking deliberate (#454).
 *
 * Gateway-shaped on purpose: a runtime snapshot is active, which is the state
 * every gateway-side write happens in.
 */
describe("config writes persist only what the caller set", () => {
  it("adds no schema defaults the candidate never carried", async () => {
    await withTempHome("openclaw-write-defaults-", async (home) => {
      const configPath = path.join(home, ".openclaw", "openclaw.json");
      await fs.mkdir(path.dirname(configPath), { recursive: true });
      const seed = {
        gateway: { mode: "local" },
        channels: { telegram: { accounts: { main: { enabled: true, botToken: "1:a" } } } },
      };
      await fs.writeFile(configPath, `${JSON.stringify(seed, null, 2)}\n`, "utf8");
      clearConfigCache();
      clearSecretsRuntimeSnapshot();

      const read = await readConfigFileSnapshotForWrite();
      activateSecretsRuntimeSnapshot(
        await prepareSecretsRuntimeSnapshot({
          config: loadConfig(),
          agentDirs: [],
          loadAuthStore: () => ({ version: 1, profiles: {} }),
        }),
      );

      // One deliberate change, nothing else.
      await writeConfigFile(
        { ...(read.snapshot.resolved as Record<string, unknown>), logging: { level: "info" } } as never,
        read.writeOptions,
      );

      const disk = JSON.parse(await fs.readFile(configPath, "utf-8")) as Record<string, any>;
      expect(disk.logging).toEqual({ level: "info" });
      // The telegram account keeps exactly the two fields it was given.
      expect(Object.keys(disk.channels.telegram.accounts.main).sort()).toEqual([
        "botToken",
        "enabled",
      ]);
      // And no default-only sections appear from nowhere.
      expect(disk.channels.telegram.dmPolicy).toBeUndefined();
      expect(disk.channels.telegram.groupPolicy).toBeUndefined();
      expect(disk.commands).toBeUndefined();

      clearSecretsRuntimeSnapshot();
    });
  });
});
