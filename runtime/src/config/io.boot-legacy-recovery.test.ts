/**
 * A tenant whose config holds a retired key (a retired skill's entry, say) and
 * an Anthropic sign-in must boot with both handled in place: the legacy
 * migration removes the retired key, and the sign-in's registration stays, so
 * a new chat and onboarding arrive with the routed model. The first boot read
 * once recovered from the backup ring on the legacy entry alone, swapped the
 * file for an older backup without the registration, and the route had no
 * model ("agent model: none (no provider connected)", 4.0.25 on a prod tenant).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveConfiguredModelRef } from "../agents/model-selection.js";
import { setProvidersDbPathForTests } from "../agents/providers/store.js";
import { flushRouterCaches } from "../agents/routing/router.js";
import { setRoutingDbPathForTests } from "../agents/routing/store.js";
import { clearConfigRecoveryAttempted } from "./io-recovery.js";
import { withEnvOverride, withTempHome, writePlayerOneConfig } from "./test-helpers.js";

const {
  loadConfig,
  migrateLegacyConfig,
  readConfigFileSnapshotForWrite,
  readGatewayBootConfigSnapshot,
  writeConfigFile,
} = await vi.importActual<typeof import("./config.js")>("./config.js");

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
  setRoutingDbPathForTests(null);
  setProvidersDbPathForTests(null);
  flushRouterCaches();
  clearConfigRecoveryAttempted();
});

describe("booting on a config with a retired key and an Anthropic sign-in", () => {
  it("migrates the retired key in place, keeps the sign-in, and the route names a model with no decision model", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "boot-legacy-recovery-"));
    setRoutingDbPathForTests(path.join(dir, "routing.db"));
    setProvidersDbPathForTests(path.join(dir, "providers.db"));
    flushRouterCaches();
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

        // No decision model, no routing table: the natural routing names the
        // Anthropic sign-in's model, which is what a new chat and onboarding show.
        const model = resolveConfiguredModelRef({ cfg: loadConfig() });
        expect(model?.provider).toBe("anthropic");
        expect(model?.model).toBeTruthy();
      });
    });
  });
});
