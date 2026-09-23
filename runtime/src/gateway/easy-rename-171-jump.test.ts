import crypto from "node:crypto";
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
  setEasyclawLoadPathNoticeEmitterForTests,
} from "../config/container-bootstrap.js";
import { clearConfigSnapshotCache } from "../config/io.js";
import { resolveConfigPath } from "../config/paths.js";
import { applyPluginAutoEnable } from "../config/plugin-auto-enable.js";
import { applyConfigOverrides } from "../config/runtime-overrides.js";
import { closeEasyDb, setEasyDbPathForTests } from "../easy-db/database.js";
import { claimGatewayProcessOwnership } from "../infra/gateway-process-context.js";
import { prepareEasyMigrations, runEasyMigrations } from "../migrations/index.js";
import type { EasyMigrationRunSummary } from "../migrations/types.js";
import { withEnvAsync } from "../test-utils/env.js";
import { ensureGatewayStartupAuth } from "./startup-auth.js";

/**
 * THE 171 JUMP (operator constraint, 2026-09-01): most of the fleet moves from
 * 0.3.171-or-older, pre-plugin-migration state, DIRECTLY to the rename version
 * in one boot. That boot must correctly sequence every accumulated migration
 * -- the team-orchestration retirement scrub, the retired bundled-extension
 * load-path drops (/app/easy-models, /app/email; the 0.3.178 fix guarantees
 * the reconcile runs before fail-closed validation), the agent-files state as
 * it stood at 171 -- and then the Easy-name step, LAST, beside the converged
 * artefact. The amended 1.1 ruling makes that step a structural NO-OP on
 * tenants (mountpoints and chart-owned envs) and an alias-link creation on
 * bare metal; existing installs never move.
 *
 * These cases drive the REAL boot functions in the REAL order, over fixtures
 * shaped like the surveyed fleet, and the companion source pin below holds
 * that order to the shipped `startGatewayServer` -- the test runtime is not
 * the shipped runtime, so the order itself is pinned at the source level
 * (registry.boot.test.ts precedent) while the behaviour runs here against
 * real fs, real config io, real reconcile and the real migration runner.
 * The config-guard half of the jump (an invalid config must not kill the
 * runtime before the repair) is pinned with the verbatim container argv in
 * cli/program/config-guard.test.ts.
 *
 * `EASY_DISABLE_CONFIG_CACHE=1` is set because two boots share this test
 * process; each shipped boot is its own process with a cold cache, and the
 * flag is what makes the second in-process boot read cold the way a real one
 * does.
 *
 * Every env name below is the EASY spelling deliberately. `EASY_TEST_FAST`,
 * `EASY_BUNDLED_PLUGIN_ROOT` and `EASY_DISABLE_CONFIG_CACHE` are read as bare
 * `env.EASY_X` literals (the 1.2 flip), and the canon's boot mapping does not
 * run under vitest, so the OpenClaw spelling reaches nothing here. This file
 * held the retired spellings after the flip and every one of them was inert:
 * the `EASY_TEST_FAST` short-circuit in `canon/config-path.ts` stayed on and
 * the resolver answered `.openclaw`/`openclaw.json` in four cases that exist
 * to prove it answers the Easy names (2026-09-03).
 */

const tempDirs: string[] = [];

function makeTempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "easy-rename-171-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  closeEasyDb();
  setEasyDbPathForTests(null);
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

const quietLogger = { info: () => {}, warn: () => {} };

// Found by id: other migrations sort after the Easy step as the list grows.
function easyNameAliasesResult(results: EasyMigrationRunSummary["results"]) {
  return results.find((result) => result.id === "2026-09-01-easy-name-aliases");
}

/** Content-addressed tree snapshot: byte-level no-op means equal snapshots. */
function snapshotTree(root: string): Record<string, string> {
  const rows: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) {
        rows[rel] = `link:${fs.readlinkSync(full)}`;
      } else if (stat.isDirectory()) {
        rows[rel] = "dir";
        walk(full);
      } else {
        rows[rel] = `sha256:${crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex")}`;
      }
    }
  };
  walk(root);
  return rows;
}

function writePluginManifest(root: string, id: string): void {
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, "openclaw.plugin.json"), `${JSON.stringify({ id, name: id })}\n`, "utf-8");
}

function writeAgentFile(stateDir: string, id: string): string {
  const dir = path.join(stateDir, "agents", id);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "agent.json");
  fs.writeFileSync(
    file,
    `${JSON.stringify({ schemaVersion: 1, agent: { id, name: id, workspace: `~/workspace-${id}` } }, null, 2)}\n`,
    "utf-8",
  );
  return file;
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
  migrations: EasyMigrationRunSummary;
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
  let migrations: EasyMigrationRunSummary;
  try {
    // As boot does: prepare (reads the Branding file), then run.
    const prepared = await prepareEasyMigrations({ log: quietLogger });
    migrations = runEasyMigrations({ log: quietLogger, prepared });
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

describe("the 171 jump, tenant-shaped (env-pinned split layout)", () => {
  it("one boot converges the config, the Easy step is a structural no-op, and the second boot writes nothing", async () => {
    const root = makeTempRoot();
    const home = path.join(root, "home", "node");
    const oldHome = path.join(home, ".openclaw");
    const stateDir = path.join(root, "data", "state");
    const app = path.join(root, "app");
    fs.mkdirSync(oldHome, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    // The image side of a rename-version container: whatsapp, email and
    // easy-models are bundled dist-tree extensions; the old roots are gone.
    const whatsappRoot = path.join(app, "dist", "extensions", "whatsapp");
    writePluginManifest(whatsappRoot, "whatsapp");
    writePluginManifest(path.join(app, "dist", "extensions", "email"), "email");
    writePluginManifest(path.join(app, "dist", "extensions", "easy-models"), "easy-models");

    // The persisted config as the 2026-09-01 fleet survey found it on real
    // tenants: the four load paths, the team-orchestration records, agents in
    // files-only form. Written by 0.3.171, so no meta stamp games.
    const configPath = path.join(stateDir, "openclaw.json");
    fs.writeFileSync(
      configPath,
      `${JSON.stringify(
        {
          agents: { defaults: {} },
          logging: { level: "info" },
          plugins: {
            load: {
              paths: [
                path.join(app, "team-orchestration"),
                whatsappRoot,
                path.join(app, "easy-models"),
                path.join(app, "email"),
              ],
            },
            entries: { "team-orchestration": { enabled: true } },
            installs: { "team-orchestration": { version: "0.3.171" } },
            allow: ["team-orchestration", "whatsapp", "email", "easy-models"],
          },
        },
        null,
        2,
      )}\n`,
      "utf-8",
    );
    const agentFile = writeAgentFile(stateDir, "main");
    const agentBytes = fs.readFileSync(agentFile);

    // The survey's side-finding: a second config tree under the home, used by
    // the search-indexer. Pre-existing split; the jump must not touch it.
    fs.writeFileSync(path.join(oldHome, "openclaw.json"), '{"probe":"indexer"}\n', "utf-8");

    await withEnvAsync(
      {
        HOME: home,
        USERPROFILE: undefined,
        EASY_TEST_FAST: undefined,
        EASY_STATE_DIR: stateDir,
        EASY_CONFIG_DIR: oldHome,
        EASY_CONFIG_PATH: undefined,
        EASY_BUNDLED_PLUGIN_ROOT: app,
        EASY_DISABLE_CONFIG_CACHE: "1",
      },
      async () => {
        setEasyDbPathForTests(path.join(stateDir, "easy.db"));

        const first = await bootOnce();

        // The FIRST read survived: the fixture's `{version}`-only installs
        // record (a required-field violation) is salvageable, so the real
        // boot's fail-closed loadConfig() would have proceeded to the repair
        // steps instead of dying before them (F1, vr11-c2-boot1-attempt1).
        expect(first.initialReadSalvageable).toBe(true);

        // The accumulated scrubs converged the config in the one boot.
        expect(first.reconcile.changed).toBe(true);

        // F2 (vr11-c2-boot1): this fixture is token-less AND the reconcile
        // above wrote the scrub, so the startup-auth persist in the SAME boot
        // must still land -- one boot, no ConfigWriteConflictError, token on
        // disk. The 171 jump costs the fleet zero crashes.
        expect(first.authPersistedGeneratedToken).toBe(true);

        const converged = JSON.parse(fs.readFileSync(configPath, "utf-8")) as {
          gateway?: { auth?: { mode?: string; token?: string } };
          plugins: {
            load: { paths: string[] };
            entries: Record<string, unknown>;
            installs?: Record<string, unknown>;
            allow: string[];
          };
        };
        expect(converged.gateway?.auth?.token).toBe(first.authGeneratedToken);
        expect(converged.plugins.load.paths).toEqual([whatsappRoot]);
        expect(converged.plugins.entries["team-orchestration"]).toBeUndefined();
        expect(converged.plugins.installs?.["team-orchestration"]).toBeUndefined();
        expect(converged.plugins.entries.email).toEqual({ enabled: true });
        expect(converged.plugins.entries["easy-models"]).toEqual({ enabled: true });
        expect(converged.plugins.allow).toEqual(["easy-models", "email", "whatsapp"]);
        // 0.3.178's guarantee held: after the reconcile the config validates.
        expect(first.valid).toBe(true);

        // Agents arrived byte-for-byte.
        expect(fs.readFileSync(agentFile)).toEqual(agentBytes);

        // Every registered migration ran in id order, and the Easy step was
        // ADOPTED: a structural no-op behind the hard guard.
        const ids = first.migrations.results.map((result) => result.id);
        expect(ids).toEqual([...ids].toSorted());
        expect(ids).toContain("2026-09-01-easy-name-aliases");
        const aliasResult = easyNameAliasesResult(first.migrations.results);
        expect(aliasResult?.outcome).toBe("adopted");

        // Structural no-op: no Easy-named entry anywhere, the mountpoint-
        // and-chart-owned trees untouched, the indexer's config intact.
        expect(fs.existsSync(path.join(home, ".easy"))).toBe(false);
        expect(fs.existsSync(path.join(stateDir, "easy.json"))).toBe(false);
        expect(fs.readFileSync(path.join(oldHome, "openclaw.json"), "utf-8")).toBe('{"probe":"indexer"}\n');

        // THE SECOND BOOT WRITES NOTHING: same resolved config, same bytes
        // everywhere that matters (easy.db is the runner's own storage and the
        // one legitimately written surface, first boot only for the markers).
        const before = {
          state: snapshotTree(stateDir),
          home: snapshotTree(home),
        };
        const second = await bootOnce();
        expect(second.reconcile.changed).toBe(false);
        expect(second.autoEnableChanges).toEqual([]);
        // The persisted token holds: the second boot generates nothing.
        expect(second.authPersistedGeneratedToken).toBe(false);
        expect(second.authGeneratedToken).toBeUndefined();
        expect(second.migrations.results.map((result) => `${result.id}:${result.outcome}`)).toEqual(
          ids.map((id) => `${id}:already-marked`),
        );
        const after = {
          state: snapshotTree(stateDir),
          home: snapshotTree(home),
        };
        // easy.db (and its WAL siblings) belong to the runner; everything else
        // must be byte-identical.
        const stripDb = (rows: Record<string, string>) =>
          Object.fromEntries(Object.entries(rows).filter(([rel]) => !path.basename(rel).startsWith("easy.db")));
        expect(stripDb(after.state)).toEqual(stripDb(before.state));
        expect(after.home).toEqual(before.home);
      },
    );
  });
});

describe("the 171 jump, token-present control (F2's negative space)", () => {
  it("a config that already carries its token takes the same boot with no auth write at all", async () => {
    // The control for the F2 pin above: the startup-auth step must be a
    // read-only no-op when the token is present, so the fix to the token-less
    // path cannot have changed the fleet's ordinary boots (every tenant with
    // a persisted token, i.e. all of them after their first converged boot).
    const root = makeTempRoot();
    const home = path.join(root, "home");
    const oldHome = path.join(home, ".openclaw");
    const emptyApp = path.join(root, "app-empty");
    fs.mkdirSync(oldHome, { recursive: true });
    fs.mkdirSync(emptyApp, { recursive: true });

    const configPath = path.join(oldHome, "openclaw.json");
    fs.writeFileSync(
      configPath,
      `${JSON.stringify(
        {
          agents: { defaults: {} },
          logging: { level: "info" },
          gateway: { auth: { mode: "token", token: "fixture-token-that-is-long-enough" } },
          plugins: {
            load: { paths: [path.join(oldHome, "extensions", "team-orchestration")] },
            entries: { "team-orchestration": { enabled: true } },
            allow: ["team-orchestration"],
          },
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
        EASY_TEST_FAST: undefined,
        EASY_STATE_DIR: undefined,
        EASY_CONFIG_DIR: undefined,
        EASY_CONFIG_PATH: undefined,
        EASY_BUNDLED_PLUGIN_ROOT: emptyApp,
        EASY_DISABLE_CONFIG_CACHE: "1",
      },
      async () => {
        setEasyDbPathForTests(path.join(oldHome, "easy.db"));

        const first = await bootOnce();

        // The reconcile wrote (the scrub), and the auth step wrote NOTHING:
        // no generated token, no persist, the fixture token untouched.
        expect(first.reconcile.changed).toBe(true);
        expect(first.authPersistedGeneratedToken).toBe(false);
        expect(first.authGeneratedToken).toBeUndefined();
        const converged = JSON.parse(fs.readFileSync(configPath, "utf-8")) as {
          gateway?: { auth?: { token?: string } };
        };
        expect(converged.gateway?.auth?.token).toBe("fixture-token-that-is-long-enough");
      },
    );
  });
});

describe("the 171 jump, bare-metal-shaped (mai: no path env at all)", () => {
  it("one boot scrubs the retirement references and adds the alias links; the second boot is a byte-level no-op", async () => {
    const root = makeTempRoot();
    const home = path.join(root, "home");
    const oldHome = path.join(home, ".openclaw");
    const emptyApp = path.join(root, "app-empty");
    fs.mkdirSync(oldHome, { recursive: true });
    fs.mkdirSync(emptyApp, { recursive: true });

    const configPath = path.join(oldHome, "openclaw.json");
    fs.writeFileSync(
      configPath,
      `${JSON.stringify(
        {
          agents: { defaults: {} },
          logging: { level: "info" },
          plugins: {
            load: { paths: [path.join(oldHome, "extensions", "team-orchestration")] },
            entries: { "team-orchestration": { enabled: true } },
            allow: ["team-orchestration"],
          },
        },
        null,
        2,
      )}\n`,
      "utf-8",
    );
    const agentFile = writeAgentFile(oldHome, "main");
    const agentBytes = fs.readFileSync(agentFile);
    // A tenant-skill-style hardcoded artefact inside the tree.
    const skillFile = path.join(oldHome, "workspaces", "main", "SOUL.md");
    fs.mkdirSync(path.dirname(skillFile), { recursive: true });
    fs.writeFileSync(skillFile, "# soul\n", "utf-8");

    await withEnvAsync(
      {
        HOME: home,
        USERPROFILE: undefined,
        EASY_TEST_FAST: undefined,
        EASY_STATE_DIR: undefined,
        EASY_CONFIG_DIR: undefined,
        EASY_CONFIG_PATH: undefined,
        EASY_BUNDLED_PLUGIN_ROOT: emptyApp,
        EASY_DISABLE_CONFIG_CACHE: "1",
      },
      async () => {
        setEasyDbPathForTests(path.join(oldHome, "easy.db"));

        const first = await bootOnce();

        // Control for the F1 pin above: this fixture's invalidity (a dead load
        // path) was always salvageable, and stays so.
        expect(first.initialReadSalvageable).toBe(true);

        // F2 on the bare-metal branch (vr11-c3-boot1): token-less config plus
        // a config-changing reconcile in one boot -- the startup-auth persist
        // must land in that same boot.
        expect(first.authPersistedGeneratedToken).toBe(true);

        // The retirement scrub ran on the bare-metal branch too.
        const converged = JSON.parse(fs.readFileSync(configPath, "utf-8")) as {
          gateway?: { auth?: { token?: string } };
          plugins: { load: { paths: string[] }; entries: Record<string, unknown> };
        };
        expect(converged.plugins.load.paths).toEqual([]);
        expect(converged.plugins.entries["team-orchestration"]).toBeUndefined();
        expect(converged.gateway?.auth?.token).toBe(first.authGeneratedToken);

        // The Easy step RAN here: this is the write surface.
        const aliasResult = easyNameAliasesResult(first.migrations.results);
        expect(aliasResult?.id).toBe("2026-09-01-easy-name-aliases");
        expect(aliasResult?.outcome).toBe("ran");
        expect(aliasResult?.verified).toBe(true);

        // The links exist, relative, functional; the real tree never moved.
        expect(fs.readlinkSync(path.join(home, ".easy"))).toBe(".openclaw");
        expect(fs.readlinkSync(path.join(oldHome, "easy.json"))).toBe("openclaw.json");
        expect(fs.lstatSync(oldHome).isSymbolicLink()).toBe(false);
        expect(fs.lstatSync(configPath).isSymbolicLink()).toBe(false);
        // A hardcoded old absolute path is still a REAL path (the Fold-bind /
        // rclone / tenant-skill shape) ...
        expect(fs.lstatSync(skillFile).isFile()).toBe(true);
        // ... and the same artefact is reachable through the Easy spelling.
        expect(fs.readFileSync(path.join(home, ".easy", "workspaces", "main", "SOUL.md"), "utf-8")).toBe("# soul\n");
        // Agents intact byte-for-byte.
        expect(fs.readFileSync(agentFile)).toEqual(agentBytes);

        // THE SPELLING FLIP (operator ruling, 2026-09-02): the moment the
        // links exist, the resolver answers the Easy names -- through the
        // link, on a tree that never moved. No host re-home is required for
        // the product to stop displaying `.openclaw`, and the answer still
        // opens the one real config.
        expect(resolveConfigPath()).toBe(path.join(home, ".easy", "easy.json"));
        expect(fs.realpathSync(resolveConfigPath())).toBe(fs.realpathSync(configPath));

        // Second boot: byte-level no-op outside the runner's own database.
        const before = snapshotTree(home);
        const second = await bootOnce();
        expect(second.reconcile.changed).toBe(false);
        expect(second.authPersistedGeneratedToken).toBe(false);
        expect(second.migrations.results.every((result) => result.outcome === "already-marked")).toBe(true);
        const stripDb = (rows: Record<string, string>) =>
          Object.fromEntries(Object.entries(rows).filter(([rel]) => !path.basename(rel).startsWith("easy.db")));
        expect(stripDb(snapshotTree(home))).toEqual(stripDb(before));
      },
    );
  });
});

describe("the re-homed install (mai, 2026-09-02: the real tree carries the Easy name)", () => {
  it("boots on the Easy names, writes into the real easy.json, and leaves the old link standing", async () => {
    // Per-install re-homing was always allowed by the 1.1 ruling: operator
    // driven, never automatic. It inverts BOTH pairs -- real `~/.easy` with
    // `~/.openclaw` a relative link, real `easy.json` with `openclaw.json` a
    // relative link -- and this boot proves the inverted shape is as ordinary
    // as the other one: the resolver answers the Easy names, io.ts's realpath
    // targeting puts the startup-auth write in the real file, and the old
    // link survives it (an atomic rename replaces the final component, so a
    // write addressed AT the link would have destroyed it).
    const root = makeTempRoot();
    const home = path.join(root, "home");
    const realHome = path.join(home, ".easy");
    const emptyApp = path.join(root, "app-empty");
    fs.mkdirSync(realHome, { recursive: true });
    fs.mkdirSync(emptyApp, { recursive: true });
    fs.symlinkSync(".easy", path.join(home, ".openclaw"));

    const realConfig = path.join(realHome, "easy.json");
    fs.writeFileSync(
      realConfig,
      `${JSON.stringify(
        {
          agents: { defaults: {} },
          logging: { level: "info" },
          plugins: {
            load: { paths: [path.join(realHome, "extensions", "team-orchestration")] },
            entries: { "team-orchestration": { enabled: true } },
            allow: ["team-orchestration"],
          },
        },
        null,
        2,
      )}\n`,
      "utf-8",
    );
    fs.symlinkSync("easy.json", path.join(realHome, "openclaw.json"));

    await withEnvAsync(
      {
        HOME: home,
        USERPROFILE: undefined,
        EASY_TEST_FAST: undefined,
        EASY_STATE_DIR: undefined,
        EASY_CONFIG_DIR: undefined,
        EASY_CONFIG_PATH: undefined,
        EASY_BUNDLED_PLUGIN_ROOT: emptyApp,
        EASY_DISABLE_CONFIG_CACHE: "1",
      },
      async () => {
        setEasyDbPathForTests(path.join(realHome, "easy.db"));

        // The resolver answers the Easy names because they are what exists.
        expect(resolveConfigPath()).toBe(realConfig);

        const first = await bootOnce();
        expect(first.reconcile.changed).toBe(true);
        expect(first.authPersistedGeneratedToken).toBe(true);

        // The write landed in the REAL file, addressed by the Easy spelling.
        const converged = JSON.parse(fs.readFileSync(realConfig, "utf-8")) as {
          gateway?: { auth?: { token?: string } };
          plugins: { load: { paths: string[] } };
        };
        expect(converged.gateway?.auth?.token).toBe(first.authGeneratedToken);
        expect(converged.plugins.load.paths).toEqual([]);
        // The old-named link survived the atomic replace and still opens the
        // same bytes: a hardcoded `openclaw.json` path keeps working.
        const oldSpelled = path.join(realHome, "openclaw.json");
        expect(fs.lstatSync(oldSpelled).isSymbolicLink()).toBe(true);
        expect(fs.readlinkSync(oldSpelled)).toBe("easy.json");
        expect(fs.readFileSync(oldSpelled, "utf-8")).toBe(fs.readFileSync(realConfig, "utf-8"));
        // ... and so does the old-named home.
        expect(fs.realpathSync(path.join(home, ".openclaw", "openclaw.json"))).toBe(fs.realpathSync(realConfig));

        // The alias step found both pairs already aliased (in the other
        // direction) before it ran, so the runner ADOPTS the marker with zero
        // filesystem writes -- the same shape a tenant takes, for the opposite
        // reason. (The journal line and the audit record that name the Easy
        // spelling are pinned in the migration's own suite, where `run` can be
        // driven past the adopt.)
        const aliasResult = easyNameAliasesResult(first.migrations.results);
        expect(aliasResult?.id).toBe("2026-09-01-easy-name-aliases");
        expect(aliasResult?.outcome).toBe("adopted");
        expect(fs.lstatSync(realHome).isSymbolicLink()).toBe(false);
        expect(fs.readlinkSync(path.join(home, ".openclaw"))).toBe(".easy");
      },
    );
  });
});

describe("the fresh install (never learns the old name)", () => {
  it("a barren home resolves to real Easy names, adopts the migration, and creates no symlink", async () => {
    const root = makeTempRoot();
    const home = path.join(root, "home");
    const emptyApp = path.join(root, "app-empty");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(emptyApp, { recursive: true });

    await withEnvAsync(
      {
        HOME: home,
        USERPROFILE: undefined,
        EASY_TEST_FAST: undefined,
        EASY_STATE_DIR: undefined,
        EASY_CONFIG_DIR: undefined,
        EASY_CONFIG_PATH: undefined,
        EASY_BUNDLED_PLUGIN_ROOT: emptyApp,
        EASY_DISABLE_CONFIG_CACHE: "1",
      },
      async () => {
        setEasyDbPathForTests(path.join(root, "easy.db"));

        // The resolver's fresh-install default: Easy names.
        expect(resolveConfigPath()).toBe(path.join(home, ".easy", "easy.json"));

        const first = await bootOnce();
        expect(first.reconcile.reason).toBe("missing-config");
        const aliasResult = easyNameAliasesResult(first.migrations.results);
        expect(aliasResult?.id).toBe("2026-09-01-easy-name-aliases");
        expect(aliasResult?.outcome).toBe("adopted");

        // The boot's one write surface is the startup-auth persist: a fresh
        // install has no token, so the first boot generates one and its write
        // CREATES the config -- under the Easy name, as a real file. (The CAS
        // baseline here is "no file existed", which still holds at write time:
        // no earlier boot writer runs on a missing config.)
        expect(first.authPersistedGeneratedToken).toBe(true);
        const freshConfig = JSON.parse(fs.readFileSync(path.join(home, ".easy", "easy.json"), "utf-8")) as {
          gateway?: { auth?: { token?: string } };
        };
        expect(freshConfig.gateway?.auth?.token).toBe(first.authGeneratedToken);

        // Nothing old-named exists, and no symlink was created: a fresh
        // install has a real ~/.easy the moment something writes it (the auth
        // persist above), and never a link.
        expect(fs.existsSync(path.join(home, ".openclaw"))).toBe(false);
        const easyHome = path.join(home, ".easy");
        expect(fs.lstatSync(easyHome).isSymbolicLink()).toBe(false);
        expect(fs.lstatSync(path.join(easyHome, "easy.json")).isSymbolicLink()).toBe(false);
      },
    );
  });
});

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
      "runEasyMigrations({ prepared: await prepareEasyMigrations() })",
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
 * The freeze commit renamed `easyclaw/` to `runtime/`. mai loads its
 * voice-call extension out of its own bare-metal checkout, so its config
 * carried `<checkout>/easyclaw/extensions/voice-call` -- a path that stopped
 * existing the moment the husk was removed. Every boot since prints
 * "Invalid config ... plugin path not found".
 *
 * The repair is a RENAME, not a drop. The 2026-09-01 ai.host.example.com post-mortem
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
  function makeRehomedHome(root: string): { home: string; easyHome: string } {
    const home = path.join(root, "home");
    const easyHome = path.join(home, ".easy");
    fs.mkdirSync(easyHome, { recursive: true });
    fs.symlinkSync(".easy", path.join(home, ".openclaw"));
    return { home, easyHome };
  }

  function writeConfig(easyHome: string, loadPaths: string[]): string {
    const configPath = path.join(easyHome, "openclaw.json");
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
    fs.symlinkSync("openclaw.json", path.join(easyHome, "easy.json"));
    return configPath;
  }

  const readPaths = (configPath: string): string[] =>
    (
      JSON.parse(fs.readFileSync(configPath, "utf-8")) as {
        plugins: { load: { paths: string[] } };
      }
    ).plugins.load.paths;

  it("repoints a dead /easyclaw/ load path at its existing /runtime/ twin, once, and says so", async () => {
    const root = makeTempRoot();
    const { home, easyHome } = makeRehomedHome(root);
    const emptyApp = path.join(root, "app-empty");
    fs.mkdirSync(emptyApp, { recursive: true });

    // The checkout after the freeze commit: `runtime/` is there, `easyclaw/`
    // is the husk the deploy removed.
    const checkout = path.join(root, "easy");
    const livingTwin = path.join(checkout, "runtime", "extensions", "voice-call");
    writePluginManifest(livingTwin, "voice-call");
    const deadPath = path.join(checkout, "easyclaw", "extensions", "voice-call");
    expect(fs.existsSync(deadPath)).toBe(false);

    // The second entry is mai's other load path: a live one that must not move.
    const liveWhatsapp = path.join(root, "npm-global", "dist", "extensions", "whatsapp");
    writePluginManifest(liveWhatsapp, "whatsapp");

    const configPath = writeConfig(easyHome, [liveWhatsapp, deadPath]);

    const notices: string[] = [];
    setEasyclawLoadPathNoticeEmitterForTests((line) => notices.push(line));

    try {
      await withEnvAsync(
        {
          HOME: home,
          USERPROFILE: undefined,
          EASY_TEST_FAST: undefined,
          EASY_STATE_DIR: undefined,
          EASY_CONFIG_DIR: undefined,
          EASY_CONFIG_PATH: undefined,
          EASY_BUNDLED_PLUGIN_ROOT: emptyApp,
          EASY_DISABLE_CONFIG_CACHE: "1",
        },
        async () => {
          setEasyDbPathForTests(path.join(easyHome, "easy.db"));

          const first = await bootOnce();

          expect(first.reconcile.changed).toBe(true);
          // The audit line, in the journal block the reconcile logs.
          expect(first.reconcile.changes).toContain(`repointed renamed plugin path ${deadPath} -> ${livingTwin}`);
          // The live entry kept its place; the dead one was repointed, not dropped.
          expect(readPaths(configPath)).toEqual([liveWhatsapp, livingTwin]);
          // One notice for the boot, not one per read.
          expect(notices).toEqual([
            `[easyclaw-load-path] ${deadPath} no longer exists; the directory rename moved it to ${livingTwin}, and plugins.load.paths has been repointed there.`,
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
      setEasyclawLoadPathNoticeEmitterForTests(null);
    }
  });

  it("leaves a dead /easyclaw/ path alone when no /runtime/ twin exists (validation still reports it)", async () => {
    const root = makeTempRoot();
    const { home, easyHome } = makeRehomedHome(root);
    const emptyApp = path.join(root, "app-empty");
    fs.mkdirSync(emptyApp, { recursive: true });

    // No `runtime/` tree at all: this is a genuinely missing plugin, and a
    // guess would be worse than the honest error.
    const deadPath = path.join(root, "easy", "easyclaw", "extensions", "voice-call");
    const configPath = writeConfig(easyHome, [deadPath]);

    await withEnvAsync(
      {
        HOME: home,
        USERPROFILE: undefined,
        EASY_TEST_FAST: undefined,
        EASY_STATE_DIR: undefined,
        EASY_CONFIG_DIR: undefined,
        EASY_CONFIG_PATH: undefined,
        EASY_BUNDLED_PLUGIN_ROOT: emptyApp,
        EASY_DISABLE_CONFIG_CACHE: "1",
      },
      async () => {
        setEasyDbPathForTests(path.join(easyHome, "easy.db"));
        const first = await bootOnce();
        expect(first.reconcile.changes.some((entry) => entry.startsWith("repointed"))).toBe(false);
        expect(readPaths(configPath)).toEqual([deadPath]);
      },
    );
  });

  it("leaves an /easyclaw/ path that still exists alone (a host that has not moved)", async () => {
    const root = makeTempRoot();
    const { home, easyHome } = makeRehomedHome(root);
    const emptyApp = path.join(root, "app-empty");
    fs.mkdirSync(emptyApp, { recursive: true });

    // Both trees present. The configured one resolves, so it is not the
    // rename's business -- an operator pinning the old checkout keeps it.
    const checkout = path.join(root, "easy");
    const livePath = path.join(checkout, "easyclaw", "extensions", "voice-call");
    writePluginManifest(livePath, "voice-call");
    writePluginManifest(path.join(checkout, "runtime", "extensions", "voice-call"), "voice-call");

    const configPath = writeConfig(easyHome, [livePath]);

    await withEnvAsync(
      {
        HOME: home,
        USERPROFILE: undefined,
        EASY_TEST_FAST: undefined,
        EASY_STATE_DIR: undefined,
        EASY_CONFIG_DIR: undefined,
        EASY_CONFIG_PATH: undefined,
        EASY_BUNDLED_PLUGIN_ROOT: emptyApp,
        EASY_DISABLE_CONFIG_CACHE: "1",
      },
      async () => {
        setEasyDbPathForTests(path.join(easyHome, "easy.db"));
        const first = await bootOnce();
        expect(first.reconcile.changes.some((entry) => entry.startsWith("repointed"))).toBe(false);
        expect(readPaths(configPath)).toEqual([livePath]);
      },
    );
  });

  it("changes nothing on a tenant, whose load paths are /app/... (control)", async () => {
    const root = makeTempRoot();
    const home = path.join(root, "home", "node");
    const oldHome = path.join(home, ".openclaw");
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
    const lookalike = path.join(app, "easyclaw-tools", "thing");

    const configPath = path.join(stateDir, "openclaw.json");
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
        EASY_TEST_FAST: undefined,
        EASY_STATE_DIR: stateDir,
        EASY_CONFIG_DIR: oldHome,
        EASY_CONFIG_PATH: undefined,
        EASY_BUNDLED_PLUGIN_ROOT: app,
        EASY_DISABLE_CONFIG_CACHE: "1",
      },
      async () => {
        setEasyDbPathForTests(path.join(stateDir, "easy.db"));
        const first = await bootOnce();
        expect(first.reconcile.changes.some((entry) => entry.startsWith("repointed"))).toBe(false);
        // The tenant's own plugin and the lookalike both survive untouched.
        expect(readPaths(configPath)).toEqual([whatsappRoot, tenantPlugin, lookalike]);
      },
    );
  });
});
