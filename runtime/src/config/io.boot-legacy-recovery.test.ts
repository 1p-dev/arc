/**
 * A tenant whose config holds a retired key (a retired skill's entry, say) and
 * an Anthropic sign-in must boot with both handled in place: the legacy
 * migration removes the retired key, and the sign-in's registration stays, so
 * the route keeps its provider. The first boot read once recovered from the
 * backup ring on the legacy entry alone, swapped the file for an older backup
 * without the registration, and the route had no model ("agent model: none (no
 * provider connected)", 4.0.25 on a prod tenant).
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearConfigRecoveryAttempted } from "./io-recovery.js";
import { withEnvOverride, withTempHome, writePlayerOneConfig } from "./test-helpers.js";

const { migrateLegacyConfig, readConfigFileSnapshotForWrite, readGatewayBootConfigSnapshot, writeConfigFile } =
  await vi.importActual<typeof import("./config.js")>("./config.js");

const SIGN_IN = { "anthropic:default": { provider: "anthropic", mode: "oauth" } };

// What the backup ring holds: an older, valid config from before the sign-in
// was registered.
const OLDER_BACKUP = { gateway: { port: 18789 }, skills: { entries: { weather: { enabled: true } } } };

const CURRENT = {
  ...OLDER_BACKUP,
  auth: { profiles: SIGN_IN },
  skills: { entries: { weather: { enabled: true }, sag: { enabled: true }, "openai-whisper-api": { enabled: true } } },
};

afterEach(() => {
  clearConfigRecoveryAttempted();
});

describe("booting on a config with a retired key and an Anthropic sign-in", () => {
  it("migrates the retired key in place and keeps the sign-in registration", async () => {
    clearConfigRecoveryAttempted();

    await withEnvOverride({ PLAYER_ONE_CONFIG_RECOVERY: "1" }, async () => {
      await withTempHome(async (home) => {
        const configPath = await writePlayerOneConfig(home, CURRENT);
        await fs.promises.writeFile(`${configPath}.bak`, JSON.stringify(OLDER_BACKUP), "utf-8");

        // The gateway's first config read (server.impl.ts), before any migration.
        const first = await readGatewayBootConfigSnapshot();
        expect(first.parsed).toMatchObject({ auth: { profiles: SIGN_IN } });
        expect(fs.readdirSync(path.dirname(configPath)).some((name) => name.includes(".broken."))).toBe(false);

        // Then the legacy migration, as the boot runs it.
        const read = await readConfigFileSnapshotForWrite();
        expect(read.snapshot.legacyIssues.map((issue) => issue.path)).toEqual(
          expect.arrayContaining(["skills.entries.sag", "skills.entries.openai-whisper-api"]),
        );
        const { config: migrated } = migrateLegacyConfig(read.snapshot.parsed);
        expect(migrated).not.toBeNull();
        await writeConfigFile(migrated!, read.writeOptions);

        // The read after it: valid, the retired entries gone, the sign-in kept.
        const booted = await readGatewayBootConfigSnapshot();
        expect(booted.valid).toBe(true);
        expect(booted.config.auth?.profiles).toMatchObject(SIGN_IN);
        expect(booted.config.skills?.entries).toEqual({ weather: { enabled: true } });
      });
    });
  });

  it("still recovers a config that holds a legacy entry AND is broken beyond what the migration repairs", async () => {
    clearConfigRecoveryAttempted();
    await withEnvOverride({ PLAYER_ONE_CONFIG_RECOVERY: "1" }, async () => {
      await withTempHome(async (home) => {
        const broken = {
          ...CURRENT,
          channels: { whatsapp: { dmPolicy: "not-a-real-policy" } },
        };
        const configPath = await writePlayerOneConfig(home, broken);
        await fs.promises.writeFile(`${configPath}.bak`, JSON.stringify(OLDER_BACKUP), "utf-8");

        await readGatewayBootConfigSnapshot();

        expect(fs.readdirSync(path.dirname(configPath)).some((name) => name.includes(".broken."))).toBe(true);
        expect(JSON.parse(fs.readFileSync(configPath, "utf-8"))).toMatchObject(OLDER_BACKUP);
      });
    });
  });
});
