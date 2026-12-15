/**
 * The acpx plugin was deleted in the harness agents round (21 Nov 2026), and a stored config may still name it: its
 * entry under `plugins.entries` and its name in `plugins.allow` and `plugins.deny`. On instance.example.com and mai (22 Nov 2026)
 * every boot logged "Removed acpx from plugins.allow" while the file kept it, and harness_setup's removal of it read
 * back as a partial write: the loaded config left the name out of the list, so every write's diff against it saw no
 * change, and the merge onto the file as stored kept the name. This runs the gateway boot's own steps
 * (server.impl.ts) on a real file, and an ordinary write through the config transaction.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearPluginManifestRegistryCache } from "../plugins/manifest-registry.js";
import { RETIRED_ACPX_PLUGIN_ID } from "./retired-acpx-plugin.js";
import { withTempHome, writePlayerOneConfig } from "./test-helpers.js";

const { migrateLegacyConfig, readConfigFileSnapshot, readConfigFileSnapshotForWrite, writeConfigFile } =
  await vi.importActual<typeof import("./config.js")>("./config.js");
const { mutateConfigFile } = await vi.importActual<typeof import("./mutate.js")>("./mutate.js");

// The plugins block instance.example.com held, with a deny list beside it.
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

/**
 * A hosted 4.0.38 install (A-1126-25, 26 Nov 2026) still named the acpx extension in `plugins.load.paths`, a path in
 * the image that is gone. The migration took out the entry and the allow name but left the path, so the migrated
 * config still failed validation ("plugin path not found"), the boot wrote nothing, and every later write was refused
 * on the same path: the boot only dropped it from the copy it ran on. The shape is that install's, with fake values.
 */
const ACPX_EXTENSION_PATH = "/app/dist/extensions/acpx";

/** A plugin of the install's own on the first load path, so the acpx path is the only thing wrong. */
async function writeFixturePlugin(home: string): Promise<string> {
  const dir = path.join(home, "plugins", "fixture-plugin");
  await fs.mkdir(dir, { recursive: true });
  await fs.chmod(dir, 0o755);
  await fs.writeFile(path.join(dir, "index.js"), `export default { id: "fixture-plugin", register() {} };`, "utf-8");
  await fs.writeFile(
    path.join(dir, "1p.plugin.json"),
    JSON.stringify({
      id: "fixture-plugin",
      configSchema: { type: "object", additionalProperties: false, properties: {} },
    }),
    "utf-8",
  );
  return dir;
}

function hostedShape(fixtureDir: string) {
  return {
    plugins: {
      allow: [RETIRED_ACPX_PLUGIN_ID, "fixture-plugin"],
      deny: [],
      load: { paths: [fixtureDir, ACPX_EXTENSION_PATH] },
      entries: {
        [RETIRED_ACPX_PLUGIN_ID]: { enabled: true, config: { permissionMode: "approve-all" } },
        "fixture-plugin": { enabled: true },
      },
    },
    acp: { enabled: true, backend: RETIRED_ACPX_PLUGIN_ID },
  };
}

/** The gateway boot's legacy step (server.impl.ts): read for write, migrate, write. Returns what it would log. */
async function bootLegacyMigration(): Promise<{ migrated: boolean; changes: string[] }> {
  const initial = await readConfigFileSnapshotForWrite();
  const { config, changes, unsetPaths } = migrateLegacyConfig(initial.snapshot.parsed);
  if (!config) {
    return { migrated: false, changes };
  }
  await writeConfigFile(config, { ...initial.writeOptions, unsetPaths });
  return { migrated: true, changes };
}

describe("a config that still names the acpx extension in plugins.load.paths", () => {
  beforeEach(() => {
    clearPluginManifestRegistryCache();
  });

  it("is migrated whole at boot, the path with the entry and the allow name, and writes again after", async () => {
    await withTempHome(async (home) => {
      const fixtureDir = await writeFixturePlugin(home);
      const configPath = await writePlayerOneConfig(home, hostedShape(fixtureDir));

      const initial = await readConfigFileSnapshotForWrite();
      expect(initial.snapshot.legacyIssues.map((issue) => issue.path)).toEqual(
        expect.arrayContaining(["plugins.load.paths", "plugins.allow", `plugins.entries.${RETIRED_ACPX_PLUGIN_ID}`]),
      );

      const boot = await bootLegacyMigration();
      expect(boot.changes).not.toContain("Migration applied, but config still invalid; fix remaining issues manually.");
      expect(boot.migrated).toBe(true);
      const plugins = await persistedPlugins(configPath);
      expect(plugins.load.paths).toEqual([fixtureDir]);
      expect(plugins.allow).toEqual(["fixture-plugin"]);
      expect(plugins.entries).toEqual({ "fixture-plugin": { enabled: true } });

      const next = await readConfigFileSnapshot();
      expect(next.valid).toBe(true);
      expect(next.legacyIssues).toEqual([]);

      // The writes the install lost (the turn-limit seed, agent provisioning, skills sync) land again.
      await mutateConfigFile(
        (config) => {
          config.acp.maxConcurrentSessions = 2;
        },
        { label: "retired-acpx-load-path-test" },
      );
      expect(JSON.parse(await fs.readFile(configPath, "utf-8")).acp.maxConcurrentSessions).toBe(2);
    });
  });

  it("is migrated when the path is the only acpx left", async () => {
    await withTempHome(async (home) => {
      const fixtureDir = await writeFixturePlugin(home);
      const configPath = await writePlayerOneConfig(home, {
        plugins: { allow: ["fixture-plugin"], load: { paths: [fixtureDir, ACPX_EXTENSION_PATH] } },
      });

      const initial = await readConfigFileSnapshotForWrite();
      expect(initial.snapshot.legacyIssues.map((issue) => issue.path)).toEqual(["plugins.load.paths"]);
      expect((await bootLegacyMigration()).migrated).toBe(true);
      expect((await persistedPlugins(configPath)).load.paths).toEqual([fixtureDir]);
      expect((await readConfigFileSnapshot()).legacyIssues).toEqual([]);
    });
  });

  it("is not refused for the path before the boot has migrated it, so a write lands", async () => {
    await withTempHome(async (home) => {
      const fixtureDir = await writeFixturePlugin(home);
      const configPath = await writePlayerOneConfig(home, hostedShape(fixtureDir));

      const loaded = await readConfigFileSnapshot();
      expect(loaded.valid).toBe(true);
      expect(loaded.warnings.map((warning) => warning.path)).toContain("plugins.load.paths");

      await mutateConfigFile(
        (config) => {
          config.acp.maxConcurrentSessions = 3;
        },
        { label: "retired-acpx-load-path-test" },
      );
      const stored = JSON.parse(await fs.readFile(configPath, "utf-8"));
      expect(stored.acp.maxConcurrentSessions).toBe(3);
      // Only what the write changed: the path waits for the boot's migration.
      expect(stored.plugins.load.paths).toEqual([fixtureDir, ACPX_EXTENSION_PATH]);
    });
  });

  it("CONTROL: a missing load path that is not acpx's still refuses the config", async () => {
    await withTempHome(async (home) => {
      const fixtureDir = await writeFixturePlugin(home);
      await writePlayerOneConfig(home, {
        plugins: { allow: ["fixture-plugin"], load: { paths: [fixtureDir, "/app/dist/extensions/not-here"] } },
      });
      const loaded = await readConfigFileSnapshot();
      expect(loaded.valid).toBe(false);
      expect(loaded.issues.map((issue) => issue.path)).toContain("plugins.load.paths");
    });
  });
});
