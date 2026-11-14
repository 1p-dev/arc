/**
 * A full restore of an archive made before 4.0.29 keeps its decision model and
 * PDF model (`agents.defaults.judgementModel`, `pdfModel`). The restore's boot
 * step merges the archive's `agents` into the live config through the config
 * transaction and keeps both keys; the boot that follows carries each into its
 * kind's list, as it does for an upgraded instance, and its legacy migration
 * then removes the keys. A second boot carries nothing. Before 4.0.30 the merge
 * dropped both keys and nothing carried them.
 *
 * The archive's staged config is the fixture `test/fixtures/backup/pre-4.0.29-archive-config.json`.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeRoutingStore, readKindLists, setRoutingDbPathForTests } from "../agents/routing/store.js";
import { curatedDispatchModelId } from "../catalog/curated-models.js";
import { retiredOnePicksOf } from "../config/retired-one-pick-keys.js";
import { withTempHome, writePlayerOneConfig } from "../config/test-helpers.js";
import { seedKindListsFromConfig } from "../gateway/kind-lists-seed.js";
import { applyPendingRestore } from "./boot-restore.js";
import { PENDING_RESTORE_JOURNAL_PATH, restoreStagingDir, type PendingRestoreJournal } from "./full-contracts.js";
import { resolveRestoreRoots } from "./restore-roots.js";

const {
  loadConfig,
  migrateLegacyConfig,
  readConfigFileSnapshotForWrite,
  readGatewayBootConfigSnapshot,
  writeConfigFile,
} = await vi.importActual<typeof import("../config/config.js")>("../config/config.js");

const ARCHIVE_CONFIG = fs.readFileSync(
  path.resolve(import.meta.dirname, "../../test/fixtures/backup/pre-4.0.29-archive-config.json"),
  "utf-8",
);
// An import id is letters and digits only (full-contracts.ts `restoreStagingDir`).
const IMPORT_ID = "pre4029";
const RUNTIME = "4.0.30";
const quiet = { info: () => {}, warn: () => {} };

describe("restoring an archive from before 4.0.29", () => {
  let prefsDir: string;
  let prevPrefsEnv: string | undefined;
  beforeEach(() => {
    setRoutingDbPathForTests(":memory:");
    // The seed reads the speech preferences file: a file of this test's own, never the machine's.
    prefsDir = fs.mkdtempSync(path.join(os.tmpdir(), "restore-one-pick-prefs-"));
    prevPrefsEnv = process.env.PLAYER_ONE_TTS_PREFS;
    process.env.PLAYER_ONE_TTS_PREFS = path.join(prefsDir, "tts.json");
  });
  afterEach(() => {
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    if (prevPrefsEnv === undefined) {
      delete process.env.PLAYER_ONE_TTS_PREFS;
    } else {
      process.env.PLAYER_ONE_TTS_PREFS = prevPrefsEnv;
    }
    fs.rmSync(prefsDir, { recursive: true, force: true });
  });

  it("keeps its decision model and PDF model as the first rows of their lists, and the keys leave the config", async () => {
    await withTempHome(async (home) => {
      // The live config of a 4.0.30 instance, which holds neither key.
      const configPath = await writePlayerOneConfig(home, { agents: { defaults: { pdfMaxPages: 10 } } });

      // The restore as the applier stages it: the archive's config and a journal that merges its `agents`.
      const roots = resolveRestoreRoots();
      const staging = restoreStagingDir(IMPORT_ID);
      fs.mkdirSync(path.join(roots.state, staging), { recursive: true });
      fs.writeFileSync(path.join(roots.state, staging, "config.json"), ARCHIVE_CONFIG);
      const journal: PendingRestoreJournal = {
        v: 1,
        importId: IMPORT_ID,
        exportId: "exp-pre-4029",
        createdAt: "2026-11-14T10:00:00.000Z",
        sourceRuntimeVersion: "4.0.28",
        targetRuntimeVersion: RUNTIME,
        steps: [{ kind: "mergeConfig", from: `${staging}/config.json`, keys: ["agents"] }],
      };
      fs.mkdirSync(path.dirname(path.join(roots.state, PENDING_RESTORE_JOURNAL_PATH)), { recursive: true });
      fs.writeFileSync(path.join(roots.state, PENDING_RESTORE_JOURNAL_PATH), JSON.stringify(journal));

      // The restore's boot step, with its own config merge (the config transaction on the real file).
      const outcome = await applyPendingRestore({
        roots,
        runtimeVersion: RUNTIME,
        oldestMigrationRelease: async () => "4.0.0",
        openDatabase: async () => new DatabaseSync(":memory:"),
        log: quiet,
      });
      expect(outcome).toMatchObject({ ok: true, refused: null, failedSteps: [] });

      // The merge kept both keys, and the config still loads: a key this build retired never refuses it.
      const merged = fs.readFileSync(configPath, "utf-8");
      expect(merged).toContain("judgementModel");
      expect(merged).toContain("pdfModel");
      expect(loadConfig().agents?.defaults?.pdfMaxPages).toBe(25);

      // The boot that follows: the seed carries each value from the config as stored.
      const boot = await readGatewayBootConfigSnapshot();
      expect(boot.valid).toBe(true);
      expect(retiredOnePicksOf(boot.resolved)).toEqual({
        judgementModel: "openai/gpt-6-luna",
        pdfModel: { primary: "anthropic/claude-opus-4-6", fallbacks: ["openai/gpt-5-mini"] },
      });
      const carried = await seedKindListsFromConfig(boot.config, boot.resolved);
      expect(carried).toEqual(
        expect.arrayContaining([
          { purpose: "judgement", setting: "agents.defaults.judgementModel" },
          { purpose: "image-description", setting: "agents.defaults.pdfModel" },
        ]),
      );
      expect(readKindLists("judgement").routable[0]).toBe("openai/gpt-6-luna");
      expect(readKindLists("pdf-reading").routable.slice(0, 2)).toEqual([
        `anthropic/${curatedDispatchModelId("anthropic", "claude-opus-4-6")}`,
        `openai/${curatedDispatchModelId("openai", "gpt-5-mini")}`,
      ]);

      // Then the boot's legacy migration removes the keys, by name.
      const initial = await readConfigFileSnapshotForWrite();
      const { config: migrated, unsetPaths } = migrateLegacyConfig(initial.snapshot.parsed);
      expect(migrated).not.toBeNull();
      await writeConfigFile(migrated!, { ...initial.writeOptions, unsetPaths });
      const onDisk = fs.readFileSync(configPath, "utf-8");
      expect(onDisk).not.toContain("judgementModel");
      expect(onDisk).not.toContain("pdfModel");
      expect(onDisk).toContain("pdfMaxPages");

      // A second boot is clean, carries nothing, and the lists keep their first rows.
      const next = await readGatewayBootConfigSnapshot();
      expect(next.legacyIssues).toEqual([]);
      expect(await seedKindListsFromConfig(next.config, next.resolved)).toEqual([]);
      expect(readKindLists("judgement").routable[0]).toBe("openai/gpt-6-luna");
    });
  });
});
