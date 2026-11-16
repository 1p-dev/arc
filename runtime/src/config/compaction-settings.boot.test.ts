/**
 * An instance whose stored config was written by a build before the session
 * compaction settings boots, keeps the summary size it set and loses the fixed
 * trigger (plan session-compaction-strategies, section 02). This runs the
 * gateway boot's own steps (server.impl.ts) on a real file: read for write,
 * find the legacy entries, migrate, write through the config transaction, read
 * again.
 */
import fs from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { withTempHome, writePlayerOneConfig } from "./test-helpers.js";

const { loadConfig, migrateLegacyConfig, readConfigFileSnapshot, readConfigFileSnapshotForWrite, writeConfigFile } =
  await vi.importActual<typeof import("./config.js")>("./config.js");

const STORED = {
  agents: {
    defaults: {
      compaction: { mode: "safeguard", checkpointOutputAllowanceTokens: 6_000, triggerTokens: 70_000 },
    },
  },
};

describe("booting on a config from before the session compaction settings", () => {
  it("keeps its summary size as summary.tokens and strips triggerTokens, and the config then loads clean", async () => {
    await withTempHome(async (home) => {
      const configPath = await writePlayerOneConfig(home, STORED);

      const initial = await readConfigFileSnapshotForWrite();
      // The strict schema would refuse both keys; the boot sees them as legacy entries to migrate.
      expect(initial.snapshot.legacyIssues.map((issue) => issue.path)).toEqual(
        expect.arrayContaining([
          "agents.defaults.compaction.checkpointOutputAllowanceTokens",
          "agents.defaults.compaction.triggerTokens",
        ]),
      );

      const { config: migrated } = migrateLegacyConfig(initial.snapshot.parsed);
      expect(migrated).not.toBeNull();
      await writeConfigFile(migrated!, initial.writeOptions);

      const after = await readConfigFileSnapshot();
      expect(after.valid).toBe(true);
      expect(after.legacyIssues).toEqual([]);

      const onDisk = await fs.readFile(configPath, "utf-8");
      expect(onDisk).not.toContain("checkpointOutputAllowanceTokens");
      expect(onDisk).not.toContain("triggerTokens");

      const compaction = loadConfig().agents?.defaults?.compaction;
      expect(compaction?.summary).toEqual({ tokens: 6_000 });
      expect(compaction?.trigger).toBeUndefined();
      expect(compaction?.mode).toBe("safeguard");
    });
  });
});
