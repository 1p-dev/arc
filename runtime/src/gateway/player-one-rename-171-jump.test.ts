import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { migrateAgentsListToFiles } from "../config/agent-files-migrate.js";
import {
  clearConfigCache,
  clearRuntimeConfigSnapshot,
  readConfigFileSnapshotForWrite,
  readGatewayBootConfigSnapshot,
  writeConfigFile,
} from "../config/config.js";
import {
  reconcileContainerConfigBeforePluginDiscovery,
  setPlayerOneLoadPathNoticeEmitterForTests,
} from "../config/container-bootstrap.js";
import { clearConfigSnapshotCache } from "../config/io.js";
import { resolveConfigPath } from "../config/paths.js";
import { applyPluginAutoEnable } from "../config/plugin-auto-enable.js";
import { applyConfigOverrides } from "../config/runtime-overrides.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { claimGatewayProcessOwnership } from "../infra/gateway-process-context.js";
import { preparePlayerOneMigrations, runPlayerOneMigrations } from "../migrations/index.js";
import type { PlayerOneMigrationRunSummary } from "../migrations/types.js";
import { withEnvAsync } from "../test-utils/env.js";
import { ensureGatewayStartupAuth } from "./startup-auth.js";

/**
 * The boot's config repairs, driven through the REAL boot functions in the
 * REAL order. What is left here after the rename to Player One (Phase C1):
 *
 *   - the source pin holding that order to the shipped `startGatewayServer`
 *     (the test runtime is not the shipped runtime, so the order itself is
 *     pinned at the source level, registry.boot.test.ts precedent);
 *   - the directory-rename load-path repair, `/player-one/` to `/runtime/`.
 *
 * The 0.3.171 upgrade jump and the Player One-name alias step went with ruling 8
 * (no customer migration) and the alias migration's deletion.
 *
 * `PLAYER_ONE_DISABLE_CONFIG_CACHE=1` is set because two boots share this test
 * process; each shipped boot is its own process with a cold cache, and the
 * flag is what makes the second in-process boot read cold the way a real one
 * does.
 */

const tempDirs: string[] = [];

function makeTempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-rename-171-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

const quietLogger = { info: () => {}, warn: () => {} };

// Found by id: other migrations sort after the Player One step as the list grows.
function writePluginManifest(root: string, id: string): void {
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, "1p.plugin.json"), `${JSON.stringify({ id, name: id })}\n`, "utf-8");
}

/**
 * One boot, the shipped sequence: boot snapshot read (sanitizing), agent-files
 * migration, legacy check, container reconcile (the retirement scrubs),
 * re-read + validity, plugin auto-enable, then the one migration runner.
 * Faithful to server.impl.ts; the source pin below holds the pairing.
 */
async function bootOnce(): Promise<{
  reconcile: Awaited<ReturnType<typeof reconcileContainerConfigBeforePluginDiscovery>>;
  autoEnableChanges: string[];
  migrations: PlayerOneMigrationRunSummary;
  valid: boolean | null;
  /**
   * Whether the FIRST boot read of this boot was usable (valid as read, or
   * salvaged by the sanitizer). This is the `gateway-cli/run.ts` life-or-death
   * line: an unsalvageable first read dies at its fail-closed `loadConfig()`
   * BEFORE any of the repair steps below run (the 1.1 matrix's F1,
   * vr11-c2-boot1-attempt1: a `{version}`-only installs record -- written
   * before `source` became required -- was exactly that death).
   */
  initialReadSalvageable: boolean | null;
  /**
   * The startup-auth persist (server.impl.ts `prepareGatewayStartupConfig` ->
   * `ensureGatewayStartupAuth`, persist: true): a token-less config generates
   * a runtime token on its FIRST boot and persists it. The 1.1 matrix's F2
   * (vr11-c2-boot1 + vr11-c3-boot1, 2026-09-02): the writer's CAS baseline
   * was captured BEFORE the reconcile wrote to disk, so a token-less config
   * plus a config-changing reconcile in the same boot died once with
   * ConfigWriteConflictError -- the #664 read-before-derive class.
   */
  authPersistedGeneratedToken: boolean;
  authGeneratedToken: string | undefined;
}> {
  clearRuntimeConfigSnapshot();
  clearConfigCache();
  clearConfigSnapshotCache();

  const bootSnapshot = await readGatewayBootConfigSnapshot();
  const initialReadSalvageable = bootSnapshot.exists ? bootSnapshot.valid : null;
  if (bootSnapshot.exists) {
    await migrateAgentsListToFiles({
      config: bootSnapshot.config,
      configPath: resolveConfigPath(),
      logger: quietLogger,
    });
  }
  const initialRead = await readConfigFileSnapshotForWrite();
  expect(initialRead.snapshot.legacyIssues).toEqual([]);

  const reconcile = await reconcileContainerConfigBeforePluginDiscovery({
    env: process.env,
    logger: quietLogger,
  });

  const validated = await readGatewayBootConfigSnapshot();
  const valid = validated.exists ? validated.valid && !validated.sanitized : null;

  const autoEnable = applyPluginAutoEnable({ config: validated.config, env: process.env });
  if (autoEnable.changes.length > 0) {
    try {
      await writeConfigFile(autoEnable.config);
    } catch {
      // server.impl.ts:663 warns and continues; the shipped boot does not die
      // on a failed auto-enable persist.
    }
  }

  // The startup-auth persist, as server.impl.ts ships it: the CAS baseline is
  // a FRESH for-write read taken after the reconcile and auto-enable -- the
  // #664 read-before-derive discipline. Deriving it from the initial read
  // above is the 1.1 matrix's F2 (one ConfigWriteConflictError crash per
  // token-less jump), and the source pin below holds the shipped pairing.
  const startupAuthRead = await readConfigFileSnapshotForWrite();
  const authBootstrap = await ensureGatewayStartupAuth({
    cfg: applyConfigOverrides(validated.config),
    env: process.env,
    writeOptions: startupAuthRead.writeOptions,
    persist: true,
  });

  const ownership = claimGatewayProcessOwnership();
  let migrations: PlayerOneMigrationRunSummary;
  try {
    // As boot does: prepare (reads the Branding file), then run.
    const prepared = await preparePlayerOneMigrations({ log: quietLogger });
    migrations = runPlayerOneMigrations({ log: quietLogger, prepared });
  } finally {
    ownership.release();
  }
  return {
    reconcile,
    autoEnableChanges: autoEnable.changes,
    migrations,
    valid,
    initialReadSalvageable,
    authPersistedGeneratedToken: authBootstrap.persistedGeneratedToken,
    authGeneratedToken: authBootstrap.generatedToken,
  };
}

describe("the shipped boot order (source pin)", () => {
  it("server.impl.ts sequences the accumulated steps exactly as these cases drive them", () => {
    const source = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "server.impl.ts"), "utf-8");
    const anchors = [
      "await readGatewayBootConfigSnapshot()",
      "await migrateAgentsListToFiles({",
      "await readConfigFileSnapshotForWrite()",
      "await reconcileContainerConfigBeforePluginDiscovery({",
      "assertValidGatewayStartupConfigSnapshot(configSnapshot, { includeDoctorHint: true })",
      "applyPluginAutoEnable({",
      // F2's fix, held by position: the startup-auth persist derives its CAS
      // baseline from a for-write read taken AFTER every boot config writer
      // above (legacy migration, container reconcile, plugin auto-enable) --
      // never from the initial read those writers invalidated (#664).
      "const startupAuthConfigRead = await readConfigFileSnapshotForWrite({",
      "const authBootstrap = await prepareGatewayStartupConfig({",
      "configWriteOptions: startupAuthConfigRead.writeOptions,",
      "migrateProvidersStore(",
      "runPlayerOneMigrations({ prepared: await preparePlayerOneMigrations() })",
      'coreBootMark("before-plugins")',
    ];
    let cursor = -1;
    for (const anchor of anchors) {
      const index = source.indexOf(anchor);
      expect(index, `boot anchor missing or out of order: ${anchor}`).toBeGreaterThan(cursor);
      cursor = index;
    }
    // The 0.3.178 guarantee, held by position: the on-disk repair runs before
    // the fail-closed startup validation, and the migration runner runs after
    // both and before plugins.
    expect(source.indexOf("await reconcileContainerConfigBeforePluginDiscovery({")).toBeLessThan(
      source.indexOf("assertValidGatewayStartupConfigSnapshot(configSnapshot, { includeDoctorHint: true })"),
    );
  });
});

/**
 * THE DIRECTORY RENAME, LOAD PATHS (deploy 93's second finding, 2026-09-02).
 *
 * The freeze commit renamed `player-one/` to `runtime/`. mai loads its
 * voice-call extension out of its own bare-metal checkout, so its config
 * carried `<checkout>/player-one/extensions/voice-call` -- a path that stopped
 * existing the moment the husk was removed. Every boot since prints
 * "Invalid config ... plugin path not found".
 *
 * The repair is a RENAME, not a drop. The 2026-09-01 tenant-1a2b3c4e post-mortem
 * is explicit that dropping a load path merely because it fails to resolve
 * would silently delete a customer's plugin registration, so the reconcile
 * repoints only an entry that is gone AND carries an `easyclaw` segment AND
 * has a `runtime` twin present. Anything else is left exactly as it is and
 * validation reports it as it does today.
 *
 * These cases drive the same `bootOnce` as the jump above, so the step is
 * pinned in the real boot order beside the other load-path repairs.
 */
describe("the directory rename, load paths (mai, bare metal)", () => {
  /** mai's shape: real `~/.easy`, `~/.openclaw` a link, real `openclaw.json`. */
  function makeRehomedHome(root: string): { home: string; playerOneHome: string } {
    const home = path.join(root, "home");
    const playerOneHome = path.join(home, ".1p");
    fs.mkdirSync(playerOneHome, { recursive: true });
    fs.symlinkSync(".1p", path.join(home, ".1p"));
    return { home, playerOneHome };
  }

  function writeConfig(playerOneHome: string, loadPaths: string[]): string {
    const configPath = path.join(playerOneHome, "1p.json");
    fs.writeFileSync(
      configPath,
      `${JSON.stringify(
        {
          agents: { defaults: {} },
          logging: { level: "info" },
          gateway: { auth: { mode: "token", token: "already-present" } },
          plugins: { load: { paths: loadPaths } },
        },
        null,
        2,
      )}\n`,
      "utf-8",
    );
    fs.symlinkSync("1p.json", path.join(playerOneHome, "1p.json"));
    return configPath;
  }

  const readPaths = (configPath: string): string[] =>
    (
      JSON.parse(fs.readFileSync(configPath, "utf-8")) as {
        plugins: { load: { paths: string[] } };
      }
    ).plugins.load.paths;

  it("repoints a dead /player-one/ load path at its existing /runtime/ twin, once, and says so", async () => {
    const root = makeTempRoot();
    const { home, playerOneHome } = makeRehomedHome(root);
    const emptyApp = path.join(root, "app-empty");
    fs.mkdirSync(emptyApp, { recursive: true });

    // The checkout after the freeze commit: `runtime/` is there, `player-one/`
    // is the husk the deploy removed.
    const checkout = path.join(root, "easy");
    const livingTwin = path.join(checkout, "runtime", "extensions", "voice-call");
    writePluginManifest(livingTwin, "voice-call");
    const deadPath = path.join(checkout, "easyclaw", "extensions", "voice-call");
    expect(fs.existsSync(deadPath)).toBe(false);

    // The second entry is mai's other load path: a live one that must not move.
    const liveWhatsapp = path.join(root, "npm-global", "dist", "extensions", "whatsapp");
    writePluginManifest(liveWhatsapp, "whatsapp");

    const configPath = writeConfig(playerOneHome, [liveWhatsapp, deadPath]);

    const notices: string[] = [];
    setPlayerOneLoadPathNoticeEmitterForTests((line) => notices.push(line));

    try {
      await withEnvAsync(
        {
          HOME: home,
          USERPROFILE: undefined,
          PLAYER_ONE_TEST_FAST: undefined,
          PLAYER_ONE_STATE_DIR: undefined,
          PLAYER_ONE_CONFIG_DIR: undefined,
          PLAYER_ONE_CONFIG_PATH: undefined,
          PLAYER_ONE_BUNDLED_PLUGIN_ROOT: emptyApp,
          PLAYER_ONE_DISABLE_CONFIG_CACHE: "1",
        },
        async () => {
          setPlayerOneDbPathForTests(path.join(playerOneHome, "1p.db"));

          const first = await bootOnce();

          expect(first.reconcile.changed).toBe(true);
          // The audit line, in the journal block the reconcile logs.
          expect(first.reconcile.changes).toContain(`repointed renamed plugin path ${deadPath} -> ${livingTwin}`);
          // The live entry kept its place; the dead one was repointed, not dropped.
          expect(readPaths(configPath)).toEqual([liveWhatsapp, livingTwin]);
          // One notice for the boot, not one per read.
          expect(notices).toEqual([
            `[player-one-load-path] ${deadPath} no longer exists; the directory rename moved it to ${livingTwin}, and plugins.load.paths has been repointed there.`,
          ]);

          // Second boot: nothing left to repoint, nothing written, no second
          // notice.
          const second = await bootOnce();
          expect(second.reconcile.changed).toBe(false);
          expect(readPaths(configPath)).toEqual([liveWhatsapp, livingTwin]);
          expect(notices).toHaveLength(1);
        },
      );
    } finally {
      setPlayerOneLoadPathNoticeEmitterForTests(null);
    }
  });

  it("leaves a dead /player-one/ path alone when no /runtime/ twin exists (validation still reports it)", async () => {
    const root = makeTempRoot();
    const { home, playerOneHome } = makeRehomedHome(root);
    const emptyApp = path.join(root, "app-empty");
    fs.mkdirSync(emptyApp, { recursive: true });

    // No `runtime/` tree at all: this is a genuinely missing plugin, and a
    // guess would be worse than the honest error.
    const deadPath = path.join(root, "easy", "easyclaw", "extensions", "voice-call");
    const configPath = writeConfig(playerOneHome, [deadPath]);

    await withEnvAsync(
      {
        HOME: home,
        USERPROFILE: undefined,
        PLAYER_ONE_TEST_FAST: undefined,
        PLAYER_ONE_STATE_DIR: undefined,
        PLAYER_ONE_CONFIG_DIR: undefined,
        PLAYER_ONE_CONFIG_PATH: undefined,
        PLAYER_ONE_BUNDLED_PLUGIN_ROOT: emptyApp,
        PLAYER_ONE_DISABLE_CONFIG_CACHE: "1",
      },
      async () => {
        setPlayerOneDbPathForTests(path.join(playerOneHome, "1p.db"));
        const first = await bootOnce();
        expect(first.reconcile.changes.some((entry) => entry.startsWith("repointed"))).toBe(false);
        expect(readPaths(configPath)).toEqual([deadPath]);
      },
    );
  });

  it("leaves an /player-one/ path that still exists alone (a host that has not moved)", async () => {
    const root = makeTempRoot();
    const { home, playerOneHome } = makeRehomedHome(root);
    const emptyApp = path.join(root, "app-empty");
    fs.mkdirSync(emptyApp, { recursive: true });

    // Both trees present. The configured one resolves, so it is not the
    // rename's business -- an operator pinning the old checkout keeps it.
    const checkout = path.join(root, "easy");
    const livePath = path.join(checkout, "easyclaw", "extensions", "voice-call");
    writePluginManifest(livePath, "voice-call");
    writePluginManifest(path.join(checkout, "runtime", "extensions", "voice-call"), "voice-call");

    const configPath = writeConfig(playerOneHome, [livePath]);

    await withEnvAsync(
      {
        HOME: home,
        USERPROFILE: undefined,
        PLAYER_ONE_TEST_FAST: undefined,
        PLAYER_ONE_STATE_DIR: undefined,
        PLAYER_ONE_CONFIG_DIR: undefined,
        PLAYER_ONE_CONFIG_PATH: undefined,
        PLAYER_ONE_BUNDLED_PLUGIN_ROOT: emptyApp,
        PLAYER_ONE_DISABLE_CONFIG_CACHE: "1",
      },
      async () => {
        setPlayerOneDbPathForTests(path.join(playerOneHome, "1p.db"));
        const first = await bootOnce();
        expect(first.reconcile.changes.some((entry) => entry.startsWith("repointed"))).toBe(false);
        expect(readPaths(configPath)).toEqual([livePath]);
      },
    );
  });

  it("changes nothing on a tenant, whose load paths are /app/... (control)", async () => {
    const root = makeTempRoot();
    const home = path.join(root, "home", "node");
    const oldHome = path.join(home, ".1p");
    const stateDir = path.join(root, "data", "state");
    const app = path.join(root, "app");
    fs.mkdirSync(oldHome, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    const whatsappRoot = path.join(app, "dist", "extensions", "whatsapp");
    writePluginManifest(whatsappRoot, "whatsapp");
    // The tenant's own installed plugin in its PVC -- the shape the 2026-09-01
    // post-mortem says a repair must never touch.
    const tenantPlugin = path.join(stateDir, "plugins", "slack-mirror");
    writePluginManifest(tenantPlugin, "slack-mirror");
    // A tenant path that merely CONTAINS the word, without an `easyclaw`
    // path segment: the segment anchor is what keeps it out.
    const lookalike = path.join(app, "player-one-tools", "thing");

    const configPath = path.join(stateDir, "1p.json");
    fs.writeFileSync(
      configPath,
      `${JSON.stringify(
        {
          agents: { defaults: {} },
          logging: { level: "info" },
          gateway: { auth: { mode: "token", token: "already-present" } },
          plugins: { load: { paths: [whatsappRoot, tenantPlugin, lookalike] } },
        },
        null,
        2,
      )}\n`,
      "utf-8",
    );

    await withEnvAsync(
      {
        HOME: home,
        USERPROFILE: undefined,
        PLAYER_ONE_TEST_FAST: undefined,
        PLAYER_ONE_STATE_DIR: stateDir,
        PLAYER_ONE_CONFIG_DIR: oldHome,
        PLAYER_ONE_CONFIG_PATH: undefined,
        PLAYER_ONE_BUNDLED_PLUGIN_ROOT: app,
        PLAYER_ONE_DISABLE_CONFIG_CACHE: "1",
      },
      async () => {
        setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
        const first = await bootOnce();
        expect(first.reconcile.changes.some((entry) => entry.startsWith("repointed"))).toBe(false);
        // The tenant's own plugin and the lookalike both survive untouched.
        expect(readPaths(configPath)).toEqual([whatsappRoot, tenantPlugin, lookalike]);
      },
    );
  });
});
