import fs from "node:fs";
import path from "node:path";
import JSON5 from "json5";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cancelOperatorRequest } from "../channels/operator/registry.js";
import { clearConfigRecoveryAttempted, recoverConfigFromBackupRing } from "../config/io-recovery.js";
import { withTempHome, writePlayerOneConfig } from "../config/test-helpers.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import {
  restoreSwappedSettings,
  runSettingsSwapCheck,
  SETTINGS_SWAP_NOTICE_TITLE,
  settingsSwapBackupName,
} from "./settings-swap-notice.js";

// The 4.0.25 swap, replayed: the live config held a retired key, the boot's
// first read recovered it from the backup ring, and the original was kept
// beside the older config it was swapped for. The check offers the way back,
// once; the restore writes the original, migrated, and keeps what it replaced.

/** Not a key: only its absence from what the bell says is checked. */
const SECRET = "sk-fixture-retired-key-value"; // secret-scan-ok: fake fixture

const SIGN_IN = { "anthropic:default": { provider: "anthropic", mode: "oauth" } };
const OLDER = { gateway: { port: 18789 }, skills: { entries: { weather: { enabled: true } } } };
const ORIGINAL = {
  gateway: { port: 18789 },
  auth: { profiles: SIGN_IN },
  skills: {
    entries: {
      weather: { enabled: true },
      sag: { enabled: true, apiKey: SECRET },
      "openai-whisper-api": { enabled: true },
    },
  },
};
const SINCE_THE_SWAP = { gateway: { port: 18789 }, skills: { entries: { weather: { enabled: true } } }, ui: { x: 1 } };

type Row = { id: string; status: string; action: string | null; question: string; cancelReason: string | null };

beforeEach(() => {
  setOrchestrationDbPathForTests(":memory:");
  clearConfigRecoveryAttempted();
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  clearConfigRecoveryAttempted();
});

function bell(): Row[] {
  return getOrchestrationDb()
    .prepare("SELECT id, status, action, question, cancelReason FROM operator_requests ORDER BY createdAt, id")
    .all() as Row[];
}

function pending(): Row[] {
  return bell().filter((row) => row.status === "pending");
}

/** What the boot's recovery leaves: the older config live, the original kept, the record logged. */
function swapConfig(configPath: string, original: unknown, reason: string): void {
  fs.writeFileSync(configPath, JSON.stringify(original, null, 2), "utf-8");
  fs.writeFileSync(`${configPath}.bak`, JSON.stringify(OLDER), "utf-8");
  clearConfigRecoveryAttempted();
  const record = recoverConfigFromBackupRing(configPath, reason, { fs, json5: JSON5 });
  expect(record).not.toBeNull();
}

const SAG_REASON = "schema-invalid: skills.entries.sag: skills.entries.sag was retired with its skill";

describe("the settings-swap notice", () => {
  it("raises one notice for the 4.0.25 swap shape, with no value from the file in it", async () => {
    await withTempHome(async (home) => {
      const configPath = await writePlayerOneConfig(home, ORIGINAL);
      swapConfig(configPath, ORIGINAL, SAG_REASON);

      await runSettingsSwapCheck();

      const rows = pending();
      expect(rows).toHaveLength(1);
      expect(JSON.parse(rows[0].action ?? "{}")).toMatchObject({
        kind: "restore_settings",
        label: "Restore my settings",
      });
      expect(rows[0].question.split("\n")[0]).toBe(SETTINGS_SWAP_NOTICE_TITLE);
      expect(rows[0].question).toMatch(/swapped for an older backup \(\d+ bytes became \d+\)/);
      expect(rows[0].question).toContain("replaces any change you made since the swap");
      expect(rows[0].question).toContain(".before-restore.");
      expect(rows[0].question).not.toContain(SECRET);
      // Nothing was restored by the check.
      expect(JSON.parse(fs.readFileSync(configPath, "utf-8"))).toEqual(OLDER);
    });
  });

  it("ignores a kept file whose name is not a recovery stamp", async () => {
    await withTempHome(async (home) => {
      const configPath = await writePlayerOneConfig(home, ORIGINAL);
      swapConfig(configPath, ORIGINAL, SAG_REASON);
      fs.writeFileSync(`${configPath}.broken.old`, "{ not json", "utf-8");

      await runSettingsSwapCheck();

      expect(pending()).toHaveLength(1);
    });
  });

  it("raises it from the kept file alone when the recovery log is gone", async () => {
    await withTempHome(async (home) => {
      const configPath = await writePlayerOneConfig(home, ORIGINAL);
      swapConfig(configPath, ORIGINAL, SAG_REASON);
      fs.rmSync(path.join(path.dirname(configPath), "config-recovery.log"));

      await runSettingsSwapCheck();

      expect(pending()).toHaveLength(1);
    });
  });

  it.each([
    [
      "a retired key AND a bad value the migration cannot repair",
      { ...ORIGINAL, channels: { whatsapp: { dmPolicy: "not-a-real-policy" } } },
      "schema-invalid: channels.whatsapp.dmPolicy: Invalid option",
    ],
    [
      "a bad value and no legacy entry at all",
      { gateway: { port: "not-a-port" } },
      "schema-invalid: gateway.port: Expected number",
    ],
  ])("raises nothing for a recovery from real corruption: %s", async (_name, broken, reason) => {
    await withTempHome(async (home) => {
      const configPath = await writePlayerOneConfig(home, broken);
      swapConfig(configPath, broken, reason);

      await runSettingsSwapCheck();

      expect(bell()).toHaveLength(0);
    });
  });

  it("raises nothing for a recovery from a file that did not parse", async () => {
    await withTempHome(async (home) => {
      const configPath = await writePlayerOneConfig(home, ORIGINAL);
      fs.writeFileSync(configPath, "{ not json", "utf-8");
      fs.writeFileSync(`${configPath}.bak`, JSON.stringify(OLDER), "utf-8");
      clearConfigRecoveryAttempted();
      recoverConfigFromBackupRing(configPath, "parse: Unexpected token", { fs, json5: JSON5 });

      await runSettingsSwapCheck();

      expect(bell()).toHaveLength(0);
    });
  });

  it("does not offer an older swap over a newer recovery for real corruption", async () => {
    await withTempHome(async (home) => {
      const configPath = await writePlayerOneConfig(home, ORIGINAL);
      swapConfig(configPath, ORIGINAL, SAG_REASON);
      await new Promise((resolve) => setTimeout(resolve, 5));
      swapConfig(configPath, { gateway: { port: "not-a-port" } }, "schema-invalid: gateway.port: Expected number");

      await runSettingsSwapCheck();

      expect(bell()).toHaveLength(0);
    });
  });

  it("does not repeat on a second boot, nor after it was dismissed", async () => {
    await withTempHome(async (home) => {
      const configPath = await writePlayerOneConfig(home, ORIGINAL);
      swapConfig(configPath, ORIGINAL, SAG_REASON);

      await runSettingsSwapCheck();
      await runSettingsSwapCheck();
      expect(bell()).toHaveLength(1);

      await cancelOperatorRequest({ requestId: pending()[0].id, reason: "dismissed_by_operator" });
      await runSettingsSwapCheck();
      expect(bell()).toHaveLength(1);
      expect(pending()).toHaveLength(0);
    });
  });
});

describe("Restore my settings", () => {
  it("backs the live config up, writes the original migrated, and finishes the notice", async () => {
    await withTempHome(async (home) => {
      const configPath = await writePlayerOneConfig(home, ORIGINAL);
      swapConfig(configPath, ORIGINAL, SAG_REASON);
      // A change made after the swap.
      fs.writeFileSync(configPath, JSON.stringify(SINCE_THE_SWAP), "utf-8");
      const liveBefore = fs.readFileSync(configPath, "utf-8");
      await runSettingsSwapCheck();
      const requestId = pending()[0].id;

      const result = await restoreSwappedSettings({ requestId });

      expect(result.ok).toBe(true);
      if (!result.ok) {
        return;
      }
      // The live config is backed up first, under the name the notice gave.
      const keptName = fs.readdirSync(path.dirname(configPath)).find((n) => n.includes(".broken."))!;
      const stamp = keptName.split(".broken.")[1];
      expect(result.backup).toBe(settingsSwapBackupName(configPath, { stamp }));
      expect(fs.readFileSync(path.join(path.dirname(configPath), result.backup), "utf-8")).toBe(liveBefore);
      expect(fs.readFileSync(`${configPath}.bak`, "utf-8")).toBe(liveBefore);
      // The original is back with its retired entries migrated out, and the sign-in kept.
      const live = JSON.parse(fs.readFileSync(configPath, "utf-8"));
      expect(live.auth.profiles).toEqual(SIGN_IN);
      expect(live.skills.entries).toEqual({ weather: { enabled: true } });
      expect(live.ui).toBeUndefined();
      expect(JSON.stringify(live)).not.toContain(SECRET);
      // The kept original is untouched, and the message says what was replaced and where it is kept.
      expect(JSON.parse(fs.readFileSync(path.join(path.dirname(configPath), keptName), "utf-8"))).toEqual(ORIGINAL);
      expect(result.message).toContain("Changes made since are replaced");
      expect(result.message).toContain(result.backup);
      expect(result.message).not.toContain(SECRET);
      // The notice is finished, and a second click finds nothing to do.
      expect(pending()).toHaveLength(0);
      expect((await restoreSwappedSettings({ requestId })).ok).toBe(false);
      // The next boot does not raise it again.
      await runSettingsSwapCheck();
      expect(bell()).toHaveLength(1);
    });
  });

  it("restores nothing without an open notice for the swap", async () => {
    await withTempHome(async (home) => {
      const configPath = await writePlayerOneConfig(home, ORIGINAL);
      swapConfig(configPath, ORIGINAL, SAG_REASON);
      const before = fs.readFileSync(configPath, "utf-8");

      const unknown = await restoreSwappedSettings({ requestId: "no-such-request" });
      expect(unknown).toMatchObject({ ok: false, error: "not_actionable" });

      await runSettingsSwapCheck();
      const requestId = pending()[0].id;
      await cancelOperatorRequest({ requestId, reason: "dismissed_by_operator" });
      expect(await restoreSwappedSettings({ requestId })).toMatchObject({ ok: false, error: "not_actionable" });

      expect(fs.readFileSync(configPath, "utf-8")).toBe(before);
    });
  });

  it("leaves the config as it was when the backup cannot be made", async () => {
    await withTempHome(async (home) => {
      const configPath = await writePlayerOneConfig(home, ORIGINAL);
      swapConfig(configPath, ORIGINAL, SAG_REASON);
      await runSettingsSwapCheck();
      const before = fs.readFileSync(configPath, "utf-8");
      const copy = vi.spyOn(fs, "copyFileSync").mockImplementation(() => {
        throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      });
      try {
        const result = await restoreSwappedSettings({ requestId: pending()[0].id });
        expect(result).toMatchObject({ ok: false, error: "backup_failed" });
      } finally {
        copy.mockRestore();
      }
      expect(fs.readFileSync(configPath, "utf-8")).toBe(before);
      // The notice is still there for another try.
      expect(pending()).toHaveLength(1);
    });
  });
});
