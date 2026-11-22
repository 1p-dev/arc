/**
 * The acpx plugin was deleted in the harness agents round (21 Nov 2026), and a stored config may still name it: its
 * entry under `plugins.entries` and its name in `plugins.allow` and `plugins.deny`. On host.example.com and mai (22 Nov 2026)
 * every boot logged "Removed acpx from plugins.allow" while the file kept it, and harness_setup's removal of it read
 * back as a partial write: the loaded config left the name out of the list, so every write's diff against it saw no
 * change, and the merge onto the file as stored kept the name. This runs the gateway boot's own steps
 * (server.impl.ts) on a real file, and an ordinary write through the config transaction.
 */
import fs from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { RETIRED_ACPX_PLUGIN_ID } from "./retired-acpx-plugin.js";
import { withTempHome, writePlayerOneConfig } from "./test-helpers.js";

const { migrateLegacyConfig, readConfigFileSnapshot, readConfigFileSnapshotForWrite, writeConfigFile } =
  await vi.importActual<typeof import("./config.js")>("./config.js");
const { mutateConfigFile } = await vi.importActual<typeof import("./mutate.js")>("./mutate.js");

// The plugins block host.example.com held, with a deny list beside it.
const STORED = {
  plugins: {
    allow: [RETIRED_ACPX_PLUGIN_ID, "email", "mcp", "player-one-models", "whatsapp"],
    deny: [RETIRED_ACPX_PLUGIN_ID],
    entries: {
      [RETIRED_ACPX_PLUGIN_ID]: { enabled: true, config: { permissionMode: "approve-all" } },
      email: { enabled: true },
    },
  },
  acp: { enabled: true },
};

async function persistedPlugins(configPath: string): Promise<Record<string, any>> {
  return JSON.parse(await fs.readFile(configPath, "utf-8")).plugins;
}

describe("a config that still names the deleted acpx plugin", () => {
  it("loses its name in plugins.allow and plugins.deny and its entry at the boot's legacy migration", async () => {
    await withTempHome(async (home) => {
      const configPath = await writePlayerOneConfig(home, STORED);

      // The boot's own path: read for write, find the legacy entries, migrate, write, read again.
      const initial = await readConfigFileSnapshotForWrite();
      expect(initial.snapshot.valid).toBe(true);
      expect(initial.snapshot.legacyIssues.map((issue) => issue.path)).toEqual(
        expect.arrayContaining(["plugins.allow", "plugins.deny", `plugins.entries.${RETIRED_ACPX_PLUGIN_ID}`]),
      );
      const { config: migrated, unsetPaths } = migrateLegacyConfig(initial.snapshot.parsed);
      expect(migrated).not.toBeNull();
      await writeConfigFile(migrated!, { ...initial.writeOptions, unsetPaths });

      const plugins = await persistedPlugins(configPath);
      expect(plugins.allow).toEqual(["email", "mcp", "player-one-models", "whatsapp"]);
      expect(plugins.deny).toEqual([]);
      expect(plugins.entries).toEqual({ email: { enabled: true } });

      // The next boot finds nothing to migrate.
      const next = await readConfigFileSnapshot();
      expect(next.valid).toBe(true);
      expect(next.legacyIssues).toEqual([]);
    });
  });

  it("keeps the name in the loaded lists, so a write that drops it from plugins.allow is retained", async () => {
    await withTempHome(async (home) => {
      const configPath = await writePlayerOneConfig(home, STORED);

      const loaded = await readConfigFileSnapshot();
      expect(loaded.config.plugins?.allow).toContain(RETIRED_ACPX_PLUGIN_ID);
      expect(loaded.config.plugins?.deny).toContain(RETIRED_ACPX_PLUGIN_ID);

      await mutateConfigFile(
        (config) => {
          config.plugins.allow = config.plugins.allow.filter((id: string) => id !== RETIRED_ACPX_PLUGIN_ID);
        },
        { label: "retired-acpx-allow-test" },
      );

      const plugins = await persistedPlugins(configPath);
      expect(plugins.allow).toEqual(["email", "mcp", "player-one-models", "whatsapp"]);
      // Only what the write changed: the deny list keeps the name for the boot to drop.
      expect(plugins.deny).toEqual([RETIRED_ACPX_PLUGIN_ID]);
    });
  });

  it("CONTROL: a write that does not touch the lists leaves them as the file holds them", async () => {
    await withTempHome(async (home) => {
      const configPath = await writePlayerOneConfig(home, STORED);

      await mutateConfigFile(
        (config) => {
          config.acp.maxConcurrentSessions = 2;
        },
        { label: "retired-acpx-allow-test" },
      );

      const plugins = await persistedPlugins(configPath);
      expect(plugins.allow).toEqual(STORED.plugins.allow);
      expect(plugins.deny).toEqual(STORED.plugins.deny);
    });
  });
});
