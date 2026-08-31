import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetFileLockStateForTest } from "../plugin-sdk/file-lock.js";
import { withEnvAsync } from "../test-utils/env.js";
import { AGENTS_BACKUP_BASENAME, migrateAgentsListToFiles } from "./agent-files-migrate.js";
import { agentFilePath } from "./agent-files.js";
import {
  applyContainerConfigBootstrap,
  reconcileContainerConfigBeforePluginDiscovery,
} from "./container-bootstrap.js";
import { clearConfigRecoveryAttempted } from "./io-recovery.js";
import { clearConfigCache, clearConfigSnapshotCache, readGatewayBootConfigSnapshot } from "./io.js";
import type { OpenClawConfig } from "./types.js";

let root: string;
let bundledRoot: string;
let userPluginRoot: string;
let env: NodeJS.ProcessEnv;

function writePluginManifest(pluginRoot: string, id: string): void {
  fs.mkdirSync(pluginRoot, { recursive: true });
  fs.writeFileSync(
    path.join(pluginRoot, "openclaw.plugin.json"),
    `${JSON.stringify({ id }, null, 2)}\n`,
    "utf-8",
  );
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "container-bootstrap-test-"));
  bundledRoot = path.join(root, "app");
  userPluginRoot = path.join(root, "user-plugins", "my-plugin");
  writePluginManifest(path.join(bundledRoot, "team-orchestration"), "team-orchestration");
  writePluginManifest(userPluginRoot, "my-plugin");
  env = {
    HOME: path.join(root, "home", "node"),
    OPENCLAW_BUNDLED_PLUGIN_ROOT: bundledRoot,
    OPENCLAW_STATE_DIR: path.join(root, "state"),
  };
});

afterEach(async () => {
  vi.restoreAllMocks();
  clearConfigCache();
  clearConfigSnapshotCache();
  clearConfigRecoveryAttempted();
  await resetFileLockStateForTest();
  fs.rmSync(root, { recursive: true, force: true });
});

function env2NoArtefacts(): NodeJS.ProcessEnv {
  const bare = path.join(root, "bare-metal-root");
  fs.mkdirSync(bare, { recursive: true });
  return { ...env, OPENCLAW_BUNDLED_PLUGIN_ROOT: bare };
}

describe("container config bootstrap", () => {
  it("replaces stale image-owned plugin records and preserves unrelated user records", () => {
    const staleTeamPath = "/home/node/.openclaw/patches/team-orchestration-plugin";
    const canonicalTeamPath = path.join(bundledRoot, "team-orchestration");
    const userInstall = {
      source: "path",
      sourcePath: userPluginRoot,
      installPath: userPluginRoot,
      version: "user-owned",
    };
    const input = {
      plugins: {
        load: { paths: [staleTeamPath, canonicalTeamPath, canonicalTeamPath, userPluginRoot] },
        allow: ["my-plugin"],
        entries: {
          "my-plugin": { enabled: true, config: { keep: "byte-exact" } },
        },
        installs: {
          "team-orchestration": {
            source: "path",
            sourcePath: staleTeamPath,
            installPath: staleTeamPath,
          },
          "my-plugin": userInstall,
        },
      },
    };
    const original = structuredClone(input);

    const applied = applyContainerConfigBootstrap(input, env);

    expect(applied).not.toBeNull();
    expect(input).toEqual(original);
    // THE FLIP (chunk 23): team-orchestration is a RETIRED id -- the patch
    // alias, the canonical image root and the install record all go; the
    // user's plugin is untouched.
    expect(applied?.config.plugins.load.paths).toEqual([userPluginRoot]);
    expect(applied?.config.plugins.installs["team-orchestration"]).toBeUndefined();
    expect(applied?.config.plugins.installs["my-plugin"]).toEqual(userInstall);
    expect(applied?.config.plugins.entries["my-plugin"]).toEqual(
      original.plugins.entries["my-plugin"],
    );
    expect(applied?.config.plugins.allow).toContain("my-plugin");
    expect(applied?.config.plugins.allow).not.toContain("team-orchestration");
    expect(applied?.changes).toContain(`removed retired plugin path ${staleTeamPath}`);
    expect(applied?.changes).toContain(`removed retired plugin path ${canonicalTeamPath}`);
  });

  it("maps quarantined state-extension aliases without relying on their removed manifests", () => {
    // No image-owned load-path plugin is left (THE FLIP retired
    // team-orchestration); email and easy-models are bundled extensions. All
    // three state-dir aliases are retired rather than mapped -- nothing needs
    // a load path.
    writePluginManifest(path.join(bundledRoot, "dist", "extensions", "email"), "email");
    writePluginManifest(path.join(bundledRoot, "dist", "extensions", "easy-models"), "easy-models");
    const aliasIds = ["team-orchestration", "email", "easy-models"] as const;
    const stateExtensionPaths = aliasIds.map((id) =>
      path.join(env.OPENCLAW_STATE_DIR!, "extensions", id),
    );
    for (const retiredPath of stateExtensionPaths) {
      expect(fs.existsSync(retiredPath)).toBe(false);
    }

    const applied = applyContainerConfigBootstrap(
      {
        plugins: {
          load: { paths: [...stateExtensionPaths, userPluginRoot] },
          installs: Object.fromEntries([
            ...aliasIds.map((id) => [
              id,
              { source: "path", sourcePath: stateExtensionPaths[aliasIds.indexOf(id)] },
            ]),
            ["my-plugin", { source: "path", sourcePath: userPluginRoot }],
          ]),
        },
      },
      env,
    );

    expect(applied?.config.plugins.load.paths).toEqual([userPluginRoot]);
    for (const id of aliasIds) {
      expect(applied?.config.plugins.installs[id]).toBeUndefined();
    }
    expect(applied?.config.plugins.installs["my-plugin"]).toEqual({
      source: "path",
      sourcePath: userPluginRoot,
    });
  });

  it("no longer treats a <root>/email manifest as an image-owned load path", () => {
    // The email channel is a bundled extension, so nothing is appended for a
    // leftover manifest at the retired root, and nothing is dropped either
    // while that root still carries one (the drop below needs the root gone).
    const emailRoot = path.join(bundledRoot, "email");
    writePluginManifest(emailRoot, "email");

    const applied = applyContainerConfigBootstrap(
      { plugins: { load: { paths: [path.join(bundledRoot, "team-orchestration"), emailRoot] } } },
      env,
    );

    expect(applied?.config.plugins.load.paths).toEqual([emailRoot]);
    expect(applied?.config.plugins.entries.email).toBeUndefined();
    expect(applied?.changes).not.toContain("pinned image-owned plugin paths");
    expect(applied?.changes).not.toContain(`removed retired image-owned plugin path ${emailRoot}`);
  });

  it("drops the retired <root>/email load path once the image carries the bundled extension instead", () => {
    // A config written by an earlier boot names /app/email. With the root gone,
    // discovery would report `plugin path not found` at level error and
    // validation would turn that into a config issue (CLI fail-closed, gateway
    // CONFIG_SANITIZED), so the reconcile drops it before discovery, keeps
    // `email` allowed, seeds the entries record and clears the install record.
    const retiredEmailRoot = path.join(bundledRoot, "email");
    const bundledEmailRoot = path.join(bundledRoot, "dist", "extensions", "email");
    writePluginManifest(bundledEmailRoot, "email");
    expect(fs.existsSync(retiredEmailRoot)).toBe(false);

    const applied = applyContainerConfigBootstrap(
      {
        plugins: {
          load: { paths: [path.join(bundledRoot, "team-orchestration"), retiredEmailRoot] },
          allow: ["email", "team-orchestration"],
          installs: { email: { source: "path", sourcePath: retiredEmailRoot } },
        },
      },
      env,
    );

    expect(applied?.config.plugins.load.paths).toEqual([]);
    expect(applied?.config.plugins.allow).toEqual(["email"]);
    expect(applied?.config.plugins.entries.email).toEqual({ enabled: true });
    expect(applied?.config.plugins.installs.email).toBeUndefined();
    expect(applied?.changes).toContain(
      `removed retired image-owned plugin path ${retiredEmailRoot}`,
    );
    expect(applied?.changes).toContain("enabled email");
    expect(applied?.changes).toContain("removed image-owned install record email");
    expect(applied?.changes).not.toContain("completed bundled-safe plugin allowlist");

    // Idempotent: the second pass over the reconciled config changes nothing.
    const again = applyContainerConfigBootstrap(applied!.config, env);
    expect(again?.changes).toEqual([]);
    expect(again?.config).toEqual(applied?.config);
  });

  it("drops every other load path that carries the email manifest, as the image root used to absorb them", () => {
    // Before the move, any load path resolving to the `email` id was rewritten
    // onto the image root, so the image copy always won. The bundled copy needs
    // no load path, so those entries go instead; the outcome is the same.
    writePluginManifest(path.join(bundledRoot, "dist", "extensions", "email"), "email");
    const customEmailCopy = path.join(root, "custom", "email-plugin");
    writePluginManifest(customEmailCopy, "email");
    const stateAlias = path.join(env.OPENCLAW_STATE_DIR!, "extensions", "email");

    const applied = applyContainerConfigBootstrap(
      { plugins: { load: { paths: [stateAlias, customEmailCopy, userPluginRoot] } } },
      env,
    );

    expect(applied?.config.plugins.load.paths).toEqual([userPluginRoot]);
    expect(applied?.changes).toContain(`removed retired image-owned plugin path ${stateAlias}`);
    expect(applied?.changes).toContain(
      `removed retired image-owned plugin path ${customEmailCopy}`,
    );
    expect(applied?.config.plugins.allow).toEqual(["email", "my-plugin"]);
  });

  it("completes the allowlist and seeds the entries record from the bundled email extension on a fresh container", () => {
    // A fresh container has no load path to learn `email` from any more: the
    // reconcile detects the extension under the image's dist tree (the
    // whatsapp precedent) and completes allow + entries (the easy-models one).
    const bundledEmailRoot = path.join(bundledRoot, "dist", "extensions", "email");
    writePluginManifest(bundledEmailRoot, "email");

    const applied = applyContainerConfigBootstrap({}, env);

    expect(applied?.config.plugins.load.paths).toEqual([]);
    expect(applied?.config.plugins.allow).toEqual(["email"]);
    expect(applied?.config.plugins.entries.email).toEqual({ enabled: true });
    expect(applied?.changes).toContain("enabled email");
    expect(applied?.changes).toContain("completed bundled-safe plugin allowlist");
  });

  it("keeps an allowlist that already names email unchanged", () => {
    writePluginManifest(path.join(bundledRoot, "dist", "extensions", "email"), "email");

    const applied = applyContainerConfigBootstrap(
      {
        plugins: {
          load: { paths: [] },
          allow: ["email"],
          entries: { email: { enabled: true } },
        },
      },
      env,
    );

    expect(applied?.config.plugins.allow).toEqual(["email"]);
    expect(applied?.changes).not.toContain("completed bundled-safe plugin allowlist");
    expect(applied?.changes).not.toContain("enabled email");
  });

  it("scrubs a stale retired allow entry even when no other bundled artefact qualifies the pass", () => {
    // Nothing else image-owned is detectable, but the config still names the
    // retired id -- that reference alone qualifies the pass (an upgrade
    // tenant mid-flip must converge), and the scrub takes the entry with it.
    // The explicit email disable is not touched.
    const applied = applyContainerConfigBootstrap(
      { plugins: { allow: ["team-orchestration"], entries: { email: { enabled: false } } } },
      env,
    );

    // The scrub empties the list and the non-container convergence then
    // DELETES it: an empty allow would gate every plugin off, which no
    // pre-flip bare-metal config expressed.
    expect(applied?.config.plugins.allow).toBeUndefined();
    expect(applied?.changes).toContain("removed retired plugin allow entry team-orchestration");
    expect(applied?.changes).toContain("removed empty plugins.allow (non-container host)");
    expect(applied?.config.plugins.entries.email).toEqual({ enabled: false });
  });

  it("converges deploy-75's container seeds OFF a bare-metal host and applies no shaping (D2)", () => {
    // mai after deploy 75: no bundled artefact anywhere (bare metal), but the
    // config still names the retired plugin -- which is what made the pass
    // qualify for the first time and apply container defaults. The pass must
    // scrub the retirement refs, REMOVE the container-seeded keys, and apply
    // no container shaping at all.
    const applied = applyContainerConfigBootstrap(
      {
        plugins: {
          load: { paths: ["/home/node/.openclaw/patches/team-orchestration-plugin"] },
          allow: ["slack"],
          entries: { "team-orchestration": { enabled: true } },
        },
        channels: { slack: { enabled: true } },
        tools: { elevated: { enabled: true, allowFrom: { webchat: ["*"] } } },
      },
      env2NoArtefacts(),
    );

    expect(applied).not.toBeNull();
    expect(applied?.config.plugins.load.paths).toEqual([]);
    expect(applied?.config.plugins.entries["team-orchestration"]).toBeUndefined();
    expect(applied?.config.tools.elevated).toBeUndefined();
    expect(applied?.config.plugins.allow).toBeUndefined();
    expect(applied?.changes).toContain(
      "removed container-seeded tools.elevated (non-container host)",
    );
    expect(applied?.changes).toContain(
      "removed container-seeded allow entry slack (non-container host)",
    );
    expect(applied?.changes).toContain("removed empty plugins.allow (non-container host)");
    // No container shaping on bare metal: none of the seeds appear.
    expect(applied?.config.gateway).toBeUndefined();
    expect(applied?.config.agents).toBeUndefined();
    expect(applied?.config.browser).toBeUndefined();
    expect(applied?.config.channels).toEqual({ slack: { enabled: true } });

    // Converged: the second pass answers null (nothing references the retired
    // id any more, and nothing else qualifies on bare metal).
    const again = applyContainerConfigBootstrap(applied!.config, env2NoArtefacts());
    expect(again).toBeNull();
  });

  it("converges the seeds off mai's ACTUAL post-75 shape -- no retired reference left (D2)", () => {
    // Deploy 75's own boot already scrubbed the retirement references, so on
    // mai at deploy 76 the seeds ALONE must qualify the pass.
    const applied = applyContainerConfigBootstrap(
      {
        plugins: { allow: ["slack"] },
        channels: { slack: { enabled: true } },
        tools: { elevated: { enabled: true, allowFrom: { webchat: ["*"] } } },
      },
      env2NoArtefacts(),
    );
    expect(applied).not.toBeNull();
    expect(applied?.config.tools.elevated).toBeUndefined();
    expect(applied?.config.plugins.allow).toBeUndefined();
    const again = applyContainerConfigBootstrap(applied!.config, env2NoArtefacts());
    expect(again).toBeNull();
  });

  it("keeps an operator's own tools.elevated on a bare-metal host (not the container seed)", () => {
    const operatorElevated = { enabled: true, allowFrom: { webchat: ["ops@example.com"] } };
    const applied = applyContainerConfigBootstrap(
      {
        plugins: { allow: ["team-orchestration"] },
        tools: { elevated: operatorElevated },
      },
      env2NoArtefacts(),
    );
    expect(applied?.config.tools.elevated).toEqual(operatorElevated);
  });

  it("drops the retired /app/easy-models load path the old seed wrote, and converges (R5)", () => {
    // The pre-chunk-23 seed put `<bundledRoot>/easy-models` in plugins.load.paths;
    // the extension has been bundled under dist/extensions since chunk 11, so a
    // NEW tenant booted with a load path discovery reports as missing on every
    // boot. The generalised retired-root rule drops it exactly as it drops the
    // email root, allows the id, seeds the entries record and clears the
    // install record.
    const retiredRoot = path.join(bundledRoot, "easy-models");
    writePluginManifest(path.join(bundledRoot, "dist", "extensions", "easy-models"), "easy-models");
    expect(fs.existsSync(retiredRoot)).toBe(false);

    const applied = applyContainerConfigBootstrap(
      {
        plugins: {
          load: { paths: [path.join(bundledRoot, "team-orchestration"), retiredRoot] },
          allow: ["easy-models", "team-orchestration"],
          installs: { "easy-models": { source: "path", sourcePath: retiredRoot } },
        },
      },
      env,
    );

    expect(applied?.config.plugins.load.paths).toEqual([]);
    expect(applied?.config.plugins.allow).toEqual(["easy-models"]);
    expect(applied?.config.plugins.entries["easy-models"]).toEqual({ enabled: true });
    expect(applied?.config.plugins.installs["easy-models"]).toBeUndefined();
    expect(applied?.changes).toContain(`removed retired image-owned plugin path ${retiredRoot}`);
    expect(applied?.changes).toContain("enabled easy-models");

    // Converged boot: the second pass over the reconciled config changes nothing.
    const again = applyContainerConfigBootstrap(applied!.config, env);
    expect(again?.changes).toEqual([]);
    expect(again?.config).toEqual(applied?.config);
  });

  it("boots the chunk-23 seed shape with no retired path to drop, and allows easy-models (R5)", () => {
    // The new seed names only /app/team-orchestration. The reconcile learns
    // easy-models from the dist tree (the email precedent), so a fresh tenant's
    // allowlist carries it without any load path ever existing -- the gap that
    // previously left a bundled non-channel plugin behind the allowlist gate.
    writePluginManifest(path.join(bundledRoot, "dist", "extensions", "email"), "email");
    writePluginManifest(path.join(bundledRoot, "dist", "extensions", "easy-models"), "easy-models");

    const applied = applyContainerConfigBootstrap(
      {
        plugins: {
          load: { paths: [path.join(bundledRoot, "team-orchestration")] },
          entries: {
            "team-orchestration": { enabled: true },
            email: { enabled: true },
            "easy-models": { enabled: true },
          },
        },
      },
      env,
    );

    expect(applied?.config.plugins.load.paths).toEqual([]);
    expect(applied?.config.plugins.allow).toEqual(["easy-models", "email"]);
    expect(applied?.changes).toContain("completed bundled-safe plugin allowlist");
    // The chunk-23 seed named /app/team-orchestration; the flip retires that
    // path and the seeded entry in the same pass.
    expect(applied?.changes).toContain(
      `removed retired plugin path ${path.join(bundledRoot, "team-orchestration")}`,
    );
    expect(applied?.changes).toContain("removed retired plugin entry team-orchestration");

    // Converged boot: the second pass over the reconciled config changes nothing.
    const again = applyContainerConfigBootstrap(applied!.config, env);
    expect(again?.changes).toEqual([]);
    expect(again?.config).toEqual(applied?.config);
  });

  it("never drops a canonical load path through the retired-root rule (the whatsapp guard)", () => {
    // whatsapp's dist-tree root IS a canonical load path, which is exactly why
    // it is pinned OUT of the retired-root id list; and even for a listed id,
    // a canonical path is kept before any manifest comparison runs.
    const managedWhatsappRoot = path.join(bundledRoot, "dist", "extensions", "whatsapp");
    writePluginManifest(managedWhatsappRoot, "whatsapp");
    writePluginManifest(path.join(bundledRoot, "dist", "extensions", "easy-models"), "easy-models");

    const applied = applyContainerConfigBootstrap(
      {
        plugins: {
          load: {
            paths: [
              path.join(bundledRoot, "team-orchestration"),
              managedWhatsappRoot,
              path.join(bundledRoot, "easy-models"),
            ],
          },
        },
      },
      env,
    );

    expect(applied?.config.plugins.load.paths).toEqual([managedWhatsappRoot]);
    expect(applied?.changes).toContain(
      `removed retired image-owned plugin path ${path.join(bundledRoot, "easy-models")}`,
    );
  });

  it("keeps an explicit email disable whatever the image ships", () => {
    const bundledEmailRoot = path.join(bundledRoot, "dist", "extensions", "email");
    writePluginManifest(bundledEmailRoot, "email");

    const applied = applyContainerConfigBootstrap(
      { plugins: { entries: { email: { enabled: false } } } },
      env,
    );

    expect(applied?.config.plugins.entries.email).toEqual({ enabled: false });
  });

  it("is exactly idempotent once the current bundled path and record shape are reconciled", () => {
    const first = applyContainerConfigBootstrap(
      {
        plugins: {
          load: { paths: [path.join(bundledRoot, "team-orchestration"), userPluginRoot] },
          allow: ["my-plugin", "team-orchestration"],
          entries: { "my-plugin": { enabled: true } },
          installs: {
            "my-plugin": {
              source: "path",
              sourcePath: userPluginRoot,
              installPath: userPluginRoot,
            },
          },
        },
      },
      env,
    );
    expect(first).not.toBeNull();
    const stableBytes = JSON.stringify(first?.config);

    const second = applyContainerConfigBootstrap(first?.config ?? {}, env);

    expect(second?.changes).toEqual([]);
    expect(JSON.stringify(second?.config)).toBe(stableBytes);
  });

  it("persists once through the central writer and does not rewrite the stable result", async () => {
    const configPath = path.join(root, "state", "openclaw.json");
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    const staleTeamPath = "/home/node/.openclaw/patches/team-orchestration-plugin";
    fs.writeFileSync(
      configPath,
      `${JSON.stringify(
        {
          plugins: {
            load: { paths: [staleTeamPath, userPluginRoot] },
            allow: ["my-plugin"],
            entries: { "my-plugin": { enabled: true } },
            installs: {
              "team-orchestration": {
                source: "path",
                sourcePath: staleTeamPath,
                installPath: staleTeamPath,
              },
              "my-plugin": {
                source: "path",
                sourcePath: userPluginRoot,
                installPath: userPluginRoot,
              },
            },
          },
        },
        null,
        2,
      )}\n`,
      "utf-8",
    );
    const runtimeEnv = {
      ...env,
      VITEST: "true",
      OPENCLAW_AGENT_FILES: "0",
      OPENCLAW_CONFIG_PATH: configPath,
      OPENCLAW_CONFIG_RECOVERY: "0",
      OPENCLAW_DISABLE_CONFIG_CACHE: "1",
    };
    const logger = { info: () => {}, warn: () => {} };

    await withEnvAsync(runtimeEnv, async () => {
      const first = await reconcileContainerConfigBeforePluginDiscovery({
        env: runtimeEnv,
        logger,
      });
      expect(first.changed).toBe(true);
      const stableRaw = fs.readFileSync(configPath, "utf-8");
      const stableStat = fs.statSync(configPath, { bigint: true });

      const second = await reconcileContainerConfigBeforePluginDiscovery({
        env: runtimeEnv,
        logger,
      });

      expect(second).toEqual({ changed: false, changes: [] });
      expect(fs.readFileSync(configPath, "utf-8")).toBe(stableRaw);
      const afterStat = fs.statSync(configPath, { bigint: true });
      expect({ ino: afterStat.ino, mtimeNs: afterStat.mtimeNs, size: afterStat.size }).toEqual({
        ino: stableStat.ino,
        mtimeNs: stableStat.mtimeNs,
        size: stableStat.size,
      });
    });
  });

  it("does not let an earlier container reconciliation strip a files-only legacy roster before it is secured", async () => {
    const stateDir = path.join(root, "state");
    const configPath = path.join(stateDir, "openclaw.json");
    fs.mkdirSync(stateDir, { recursive: true });
    const originalAgents = [
      { id: "main", default: true, name: "Main" },
      { id: "helper", name: "Helper" },
    ];
    fs.writeFileSync(
      configPath,
      `${JSON.stringify(
        {
          agents: { list: originalAgents },
          plugins: {
            load: { paths: ["/home/node/.openclaw/patches/team-orchestration-plugin"] },
          },
        },
        null,
        2,
      )}\n`,
      "utf-8",
    );
    const runtimeEnv = {
      ...env,
      VITEST: "true",
      OPENCLAW_AGENT_FILES: "only",
      OPENCLAW_CONFIG_PATH: configPath,
      OPENCLAW_CONFIG_RECOVERY: "0",
      OPENCLAW_DISABLE_CONFIG_CACHE: "1",
    };
    const logger = { info: () => {}, warn: () => {} };

    await withEnvAsync(runtimeEnv, async () => {
      const reconciled = await reconcileContainerConfigBeforePluginDiscovery({
        env: runtimeEnv,
        logger,
      });
      expect(reconciled.changed).toBe(true);

      await migrateAgentsListToFiles({
        config: {} as OpenClawConfig,
        configPath,
        env: runtimeEnv,
        logger,
      });
    });

    const rootConfig = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    expect(rootConfig.agents.list).toBeUndefined();
    // The patch alias is retired outright (THE FLIP); nothing is appended.
    expect(rootConfig.plugins.load.paths).not.toContain(
      path.join(bundledRoot, "team-orchestration"),
    );
    expect(rootConfig.plugins.load.paths).not.toContain(
      "/home/node/.openclaw/patches/team-orchestration-plugin",
    );
    for (const agent of originalAgents) {
      expect(
        JSON.parse(fs.readFileSync(agentFilePath(agent.id, runtimeEnv), "utf-8")).agent,
      ).toEqual(agent);
    }
    const standingBackup = JSON.parse(
      fs.readFileSync(path.join(stateDir, AGENTS_BACKUP_BASENAME), "utf-8"),
    );
    expect(standingBackup.agents).toEqual(originalAgents);
  });

  it("recovers a corrupt root before securing its legacy roster and reconciling plugin discovery paths", async () => {
    const stateDir = path.join(root, "state");
    const configPath = path.join(stateDir, "openclaw.json");
    fs.mkdirSync(stateDir, { recursive: true });
    const originalAgents = [
      { id: "main", default: true, name: "Main" },
      { id: "helper", name: "Helper" },
    ];
    const staleTeamPath = "/home/node/.openclaw/patches/team-orchestration-plugin";
    const recoveredConfig = {
      agents: { list: originalAgents },
      plugins: { load: { paths: [staleTeamPath, userPluginRoot] } },
    } satisfies OpenClawConfig;
    fs.writeFileSync(configPath, "{ definitely corrupt\n", "utf-8");
    fs.writeFileSync(`${configPath}.bak`, `${JSON.stringify(recoveredConfig, null, 2)}\n`, "utf-8");
    const runtimeEnv = {
      ...env,
      VITEST: "true",
      OPENCLAW_AGENT_FILES: "only",
      OPENCLAW_CONFIG_PATH: configPath,
      OPENCLAW_CONFIG_RECOVERY: "1",
      OPENCLAW_DISABLE_CONFIG_CACHE: "1",
    };
    const logger = { info: () => {}, warn: () => {} };
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});

    let discoverySnapshot: Awaited<ReturnType<typeof readGatewayBootConfigSnapshot>> | undefined;
    await withEnvAsync(runtimeEnv, async () => {
      const recovered = await readGatewayBootConfigSnapshot();
      expect(recovered.valid).toBe(true);
      expect(recovered.config.agents?.list).toEqual(originalAgents);

      await migrateAgentsListToFiles({
        config: recovered.config,
        configPath,
        env: runtimeEnv,
        logger,
      });
      await reconcileContainerConfigBeforePluginDiscovery({ env: runtimeEnv, logger });
      discoverySnapshot = await readGatewayBootConfigSnapshot();
    });

    expect(discoverySnapshot?.valid).toBe(true);
    expect(
      [...(discoverySnapshot?.config.agents?.list ?? [])].sort((left, right) =>
        left.id.localeCompare(right.id),
      ),
    ).toEqual([...originalAgents].sort((left, right) => left.id.localeCompare(right.id)));
    expect(discoverySnapshot?.config.plugins?.load?.paths).toEqual([userPluginRoot]);
    const diskConfig = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    expect(diskConfig.agents.list).toBeUndefined();
    expect(diskConfig.plugins.load.paths).not.toContain(staleTeamPath);
    for (const agent of originalAgents) {
      expect(
        JSON.parse(fs.readFileSync(agentFilePath(agent.id, runtimeEnv), "utf-8")).agent,
      ).toEqual(agent);
    }
    expect(
      JSON.parse(fs.readFileSync(path.join(stateDir, AGENTS_BACKUP_BASENAME), "utf-8")).agents,
    ).toEqual(originalAgents);
  });

  it("orders boot recovery, agent migration, and container reconciliation before plugin loading", () => {
    const serverSource = fs.readFileSync(
      path.join(import.meta.dirname, "..", "gateway", "server.impl.ts"),
      "utf-8",
    );
    const recoveryIndex = serverSource.indexOf(
      "configSnapshot = await readGatewayBootConfigSnapshot()",
    );
    const migrationIndex = serverSource.indexOf("await migrateAgentsListToFiles({");
    const reconcileIndex = serverSource.indexOf(
      "await reconcileContainerConfigBeforePluginDiscovery({ env: process.env, logger: log })",
    );
    const autoEnableIndex = serverSource.indexOf("applyPluginAutoEnable(");
    const pluginLoadIndex = serverSource.indexOf("loadGatewayPlugins({");

    expect(recoveryIndex).toBeGreaterThan(-1);
    expect(migrationIndex).toBeGreaterThan(recoveryIndex);
    expect(reconcileIndex).toBeGreaterThan(migrationIndex);
    expect(reconcileIndex).toBeGreaterThan(-1);
    expect(autoEnableIndex).toBeGreaterThan(reconcileIndex);
    expect(pluginLoadIndex).toBeGreaterThan(autoEnableIndex);
  });
});
