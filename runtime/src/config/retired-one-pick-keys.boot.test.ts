/**
 * An instance whose stored config still holds the retired one-pick model
 * settings (routable model lists, phase 8) boots, keeps each choice as the
 * first row of its kind's list, and loses the key. This runs the gateway
 * boot's own steps (server.impl.ts) on a real file: the boot read, the seed on
 * the config as stored, the legacy migration written through the config
 * transaction, the read again, and a second boot that carries nothing.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeRoutingStore, readKindLists, setRoutingDbPathForTests } from "../agents/routing/store.js";
import { curatedDispatchModelId } from "../catalog/curated-models.js";
import { seedKindListsFromConfig } from "../gateway/kind-lists-seed.js";
import { RETIRED_ONE_PICK_KEY_PATHS, retiredOnePicksOf, stripRetiredOnePickKeys } from "./retired-one-pick-keys.js";
import { withTempHome, writePlayerOneConfig } from "./test-helpers.js";

const {
  loadConfig,
  migrateLegacyConfig,
  readConfigFileSnapshot,
  readConfigFileSnapshotForWrite,
  readGatewayBootConfigSnapshot,
  writeConfigFile,
} = await vi.importActual<typeof import("./config.js")>("./config.js");

const STORED = {
  agents: {
    defaults: {
      judgementModel: "openai/gpt-6-luna",
      pdfModel: { primary: "anthropic/claude-opus-4-6", fallbacks: ["openai/gpt-5-mini"] },
      pdfMaxPages: 25,
    },
  },
};

describe("booting on a config that still holds the retired one-pick model settings", () => {
  let prefsDir: string;
  let prevPrefsEnv: string | undefined;
  beforeEach(() => {
    setRoutingDbPathForTests(":memory:");
    // The seed reads the speech preferences file: a file of this test's own, never the machine's.
    prefsDir = fs.mkdtempSync(path.join(os.tmpdir(), "one-pick-boot-prefs-"));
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

  it("carries each value into its kind's list once, then the migration removes the keys and the config loads clean", async () => {
    await withTempHome(async (home) => {
      const configPath = await writePlayerOneConfig(home, STORED);

      // The config loads as it is, on every read: a key this build retired never refuses it (operator, 2026-11-14:
      // the dry run on a copy of mai's stores found `loadConfig` refusing a stored judgementModel). The loaded
      // config leaves the keys out, and the file keeps them for the seed.
      const loaded = loadConfig();
      expect(retiredOnePicksOf(loaded)).toEqual({});
      expect(loaded.agents?.defaults?.pdfMaxPages).toBe(25);

      // The boot read leaves the retired keys out of the config it hands on; the config as stored still has them.
      const boot = await readGatewayBootConfigSnapshot();
      expect(boot.valid).toBe(true);
      expect(boot.sanitized).toBeFalsy();
      expect(boot.legacyIssues.map((issue) => issue.path)).toEqual(
        expect.arrayContaining([...RETIRED_ONE_PICK_KEY_PATHS]),
      );
      expect(retiredOnePicksOf(boot.config)).toEqual({});
      expect(retiredOnePicksOf(boot.resolved)).toEqual({
        judgementModel: "openai/gpt-6-luna",
        pdfModel: STORED.agents.defaults.pdfModel,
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

      // Nothing has removed the keys from the file before the seed carried them.
      expect(fs.readFileSync(configPath, "utf-8")).toContain("judgementModel");
      expect(fs.readFileSync(configPath, "utf-8")).toContain("pdfModel");

      // The legacy migration, on the boot's own path.
      const initial = await readConfigFileSnapshotForWrite();
      const { config: migrated, changes, unsetPaths } = migrateLegacyConfig(initial.snapshot.parsed);
      expect(migrated).not.toBeNull();
      expect(changes.join("\n")).not.toContain("gpt-6-luna");
      // The write merges onto the file as stored, so the keys the loaded config never held are unset by name.
      expect(unsetPaths).toEqual([
        ["agents", "defaults", "judgementModel"],
        ["agents", "defaults", "pdfModel"],
      ]);
      await writeConfigFile(migrated!, { ...initial.writeOptions, unsetPaths });

      const after = await readConfigFileSnapshot();
      expect(after.valid).toBe(true);
      expect(after.legacyIssues).toEqual([]);
      const onDisk = fs.readFileSync(configPath, "utf-8");
      expect(onDisk).not.toContain("judgementModel");
      expect(onDisk).not.toContain("pdfModel");
      // A setting beside them stays.
      expect(onDisk).toContain("pdfMaxPages");

      // The next boot finds nothing to carry, and the lists keep their first rows.
      const next = await readGatewayBootConfigSnapshot();
      expect(await seedKindListsFromConfig(next.config, next.resolved)).toEqual([]);
      expect(readKindLists("judgement").routable[0]).toBe("openai/gpt-6-luna");
    });
  });

  it("strips only the retired keys of a defaults block, and reads no pick from a malformed value", () => {
    const defaults: Record<string, unknown> = { judgementModel: "x/y", pdfModel: 7, pdfMaxPages: 3 };
    expect(retiredOnePicksOf({ agents: { defaults } })).toEqual({ judgementModel: "x/y" });
    expect(stripRetiredOnePickKeys(defaults)).toEqual(["judgementModel", "pdfModel"]);
    expect(defaults).toEqual({ pdfMaxPages: 3 });
    expect(stripRetiredOnePickKeys(undefined)).toEqual([]);
  });
});
