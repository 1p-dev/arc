/**
 * An instance whose stored config still holds memory search's retired key
 * settings boots and simply loses them (plan one-provider-connection, phase 1;
 * the live case: a stale July Google key in
 * `agents.defaults.memorySearch.remote.apiKey` on mai). This runs the gateway
 * boot's own steps (server.impl.ts) on a real file: read for write, find the
 * legacy entries, migrate, write through the config transaction, read again.
 */
import fs from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { withTempHome, writePlayerOneConfig } from "./test-helpers.js";

const { loadConfig, migrateLegacyConfig, readConfigFileSnapshot, readConfigFileSnapshotForWrite, writeConfigFile } =
  await vi.importActual<typeof import("./config.js")>("./config.js");

// Inert fixture values, never real keys.
const STALE_KEY = "fixture-stale-july-google-key"; // secret-scan-ok: inert fixture
const VAULT_ITEM = "fixture-vault-item";

const STORED = {
  agents: {
    defaults: {
      memorySearch: {
        provider: "gemini",
        remote: { apiKey: STALE_KEY, baseUrl: "https://proxy.example/v1beta", headers: { "X-Tenant": "a" } },
      },
    },
    list: [
      {
        id: "main",
        default: true,
        memorySearch: { remote: { apiKey: { source: "vault", provider: "player-one", id: VAULT_ITEM } } },
      },
    ],
  },
};

describe("booting on a config that still holds memory search's retired settings", () => {
  it("migrates them away on the boot's own path, and the config then loads clean", async () => {
    await withTempHome(async (home) => {
      const configPath = await writePlayerOneConfig(home, STORED);

      const initial = await readConfigFileSnapshotForWrite();
      // The strict schema would refuse these keys; the boot sees them as legacy entries to migrate.
      expect(initial.snapshot.legacyIssues.map((issue) => issue.path)).toEqual(
        expect.arrayContaining(["agents.defaults.memorySearch", "agents.list"]),
      );

      const { config: migrated, changes } = migrateLegacyConfig(initial.snapshot.parsed);
      expect(migrated).not.toBeNull();
      expect(changes.join("\n")).not.toContain(STALE_KEY);
      await writeConfigFile(migrated!, initial.writeOptions);

      const after = await readConfigFileSnapshot();
      expect(after.valid).toBe(true);
      expect(after.legacyIssues).toEqual([]);
      expect(after.config.agents?.defaults?.memorySearch?.provider).toBe("gemini");

      const onDisk = await fs.readFile(configPath, "utf-8");
      expect(onDisk).not.toContain(STALE_KEY);
      expect(onDisk).not.toContain(VAULT_ITEM);
      expect(onDisk).not.toContain("proxy.example");

      const loaded = loadConfig();
      expect(loaded.agents?.defaults?.memorySearch?.provider).toBe("gemini");
      expect(JSON.stringify(loaded.agents?.defaults?.memorySearch ?? {})).not.toContain("apiKey");
      expect(loaded.agents?.list?.find((agent) => agent.id === "main")).toBeDefined();
    });
  });
});
