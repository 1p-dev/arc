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
  pendingContainerLoadPathRepair,
  reconcileContainerConfigBeforePluginDiscovery,
} from "./container-bootstrap.js";
import { clearConfigRecoveryAttempted } from "./io-recovery.js";
import { clearConfigCache, clearConfigSnapshotCache, readGatewayBootConfigSnapshot } from "./io.js";
import type { PlayerOneConfig } from "./types.js";

let root: string;
let bundledRoot: string;
let userPluginRoot: string;
let env: NodeJS.ProcessEnv;

function writePluginManifest(pluginRoot: string, id: string): void {
  fs.mkdirSync(pluginRoot, { recursive: true });
  fs.writeFileSync(path.join(pluginRoot, "1p.plugin.json"), `${JSON.stringify({ id }, null, 2)}\n`, "utf-8");
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "container-bootstrap-test-"));
  bundledRoot = path.join(root, "app");
  userPluginRoot = path.join(root, "user-plugins", "my-plugin");
  writePluginManifest(path.join(bundledRoot, "team-orchestration"), "team-orchestration");
  writePluginManifest(userPluginRoot, "my-plugin");
  env = {
    HOME: path.join(root, "home", "node"),
    PLAYER_ONE_BUNDLED_PLUGIN_ROOT: bundledRoot,
    PLAYER_ONE_STATE_DIR: path.join(root, "state"),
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
  return { ...env, PLAYER_ONE_BUNDLED_PLUGIN_ROOT: bare };
}

describe("container config bootstrap", () => {
  it("replaces stale image-owned plugin records and preserves unrelated user records", () => {
    const staleTeamPath = "/home/node/.1p/patches/team-orchestration-plugin";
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
    expect(applied?.config.plugins.entries["my-plugin"]).toEqual(original.plugins.entries["my-plugin"]);
    expect(applied?.config.plugins.allow).toContain("my-plugin");
    expect(applied?.config.plugins.allow).not.toContain("team-orchestration");
    expect(applied?.changes).toContain(`removed retired plugin path ${staleTeamPath}`);
    expect(applied?.changes).toContain(`removed retired plugin path ${canonicalTeamPath}`);
  });

  it("maps quarantined state-extension aliases without relying on their removed manifests", () => {
    // No image-owned load-path plugin is left (THE FLIP retired
    // team-orchestration); email and player-one-models are bundled extensions. All
    // three state-dir aliases are retired rather than mapped -- nothing needs
    // a load path.
    writePluginManifest(path.join(bundledRoot, "dist", "extensions", "email"), "email");
    writePluginManifest(path.join(bundledRoot, "dist", "extensions", "player-one-models"), "player-one-models");
    const aliasIds = ["team-orchestration", "email", "player-one-models"] as const;
    const stateExtensionPaths = aliasIds.map((id) => path.join(env.PLAYER_ONE_STATE_DIR!, "extensions", id));
    for (const retiredPath of stateExtensionPaths) {
      expect(fs.existsSync(retiredPath)).toBe(false);
    }

    const applied = applyContainerConfigBootstrap(
      {
        plugins: {
          load: { paths: [...stateExtensionPaths, userPluginRoot] },
          installs: Object.fromEntries([
            ...aliasIds.map((id) => [id, { source: "path", sourcePath: stateExtensionPaths[aliasIds.indexOf(id)] }]),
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
    // validation would turn that into a config issue (CLI fail-closed, runtime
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
    expect(applied?.changes).toContain(`removed retired image-owned plugin path ${retiredEmailRoot}`);
    expect(applied?.changes).toContain("enabled email");
    expect(applied?.changes).toContain("removed image-owned install record email");
    expect(applied?.changes).not.toContain("completed bundled-safe plugin allowlist");

    // Idempotent: the second pass over the reconciled config changes nothing.
    const again = applyContainerConfigBootstrap(applied!.config, env);
    expect(again?.changes).toEqual([]);
    expect(again?.config).toEqual(applied?.config);
  });

  it("tells the CLI guard which missing load paths this boot's repair removes, and only when that is everything", () => {
    // The 0.3.176 layout's three roots, as three tenants still named them on
    // 2026-09-17. The image carries email and player-one-models as bundled extensions
    // and none of the old roots.
    writePluginManifest(path.join(bundledRoot, "dist", "extensions", "email"), "email");
    writePluginManifest(path.join(bundledRoot, "dist", "extensions", "player-one-models"), "player-one-models");
    const stale = ["team-orchestration", "email", "player-one-models"].map((id) => path.join(bundledRoot, id));
    const parsed = { plugins: { load: { paths: [...stale] }, allow: ["email", "team-orchestration"] } };
    const missing = (entry: string) => ({
      path: "plugins.load.paths",
      message: `plugin: plugin path not found: ${entry}`,
    });
    const before = structuredClone(parsed);

    expect(pendingContainerLoadPathRepair({ parsed, issues: stale.map(missing), env })).toEqual(stale);
    // Read-only: the config it was handed is untouched.
    expect(parsed).toEqual(before);

    // One issue of any other kind and it does not answer.
    expect(
      pendingContainerLoadPathRepair({
        parsed,
        issues: [...stale.map(missing), { path: "channels.whatsapp", message: "invalid" }],
        env,
      }),
    ).toBeNull();

    // A missing path the repair does NOT remove (an operator's own plugin) stays a real problem.
    const operatorPath = path.join(root, "operator-plugin-gone");
    expect(
      pendingContainerLoadPathRepair({
        parsed: { plugins: { load: { paths: [...stale, operatorPath] } } },
        issues: [...stale, operatorPath].map(missing),
        env,
      }),
    ).toBeNull();

    // No issues, no config, or a host the bootstrap does not treat as a container: null.
    expect(pendingContainerLoadPathRepair({ parsed, issues: [], env })).toBeNull();
    expect(pendingContainerLoadPathRepair({ parsed: undefined, issues: stale.map(missing), env })).toBeNull();
    expect(
      pendingContainerLoadPathRepair({
        parsed: { plugins: { load: { paths: [operatorPath] } } },
        issues: [missing(operatorPath)],
        env: env2NoArtefacts(),
      }),
    ).toBeNull();
  });

  it("drops every other load path that carries the email manifest, as the image root used to absorb them", () => {
    // Before the move, any load path resolving to the `email` id was rewritten
    // onto the image root, so the image copy always won. The bundled copy needs
    // no load path, so those entries go instead; the outcome is the same.
    writePluginManifest(path.join(bundledRoot, "dist", "extensions", "email"), "email");
    const customEmailCopy = path.join(root, "custom", "email-plugin");
    writePluginManifest(customEmailCopy, "email");
    const stateAlias = path.join(env.PLAYER_ONE_STATE_DIR!, "extensions", "email");

    const applied = applyContainerConfigBootstrap(
      { plugins: { load: { paths: [stateAlias, customEmailCopy, userPluginRoot] } } },
      env,
    );

    expect(applied?.config.plugins.load.paths).toEqual([userPluginRoot]);
    expect(applied?.changes).toContain(`removed retired image-owned plugin path ${stateAlias}`);
    expect(applied?.changes).toContain(`removed retired image-owned plugin path ${customEmailCopy}`);
    expect(applied?.config.plugins.allow).toEqual(["email", "my-plugin"]);
  });

  it("completes the allowlist and seeds the entries record from the bundled email extension on a fresh container", () => {
    // A fresh container has no load path to learn `email` from any more: the
    // reconcile detects the extension under the image's dist tree (the
    // whatsapp precedent) and completes allow + entries (the player-one-models one).
    const bundledEmailRoot = path.join(bundledRoot, "dist", "extensions", "email");
    writePluginManifest(bundledEmailRoot, "email");

    const applied = applyContainerConfigBootstrap({}, env);

    expect(applied?.config.plugins.load.paths).toEqual([]);
    expect(applied?.config.plugins.allow).toEqual(["email"]);
    expect(applied?.config.plugins.entries.email).toEqual({ enabled: true });
    expect(applied?.changes).toContain("enabled email");
    expect(applied?.changes).toContain("completed bundled-safe plugin allowlist");
  });

  it("allows the bundled coding-harness channel on a container, which nothing configures", () => {
    // `mcp` has no `channels.mcp` entry and no retired root, so without its
    // own list a container's allowlist never names it and agents there could
    // not message a harness at all. Allowed, not seeded: the manifest's
    // `enabledByDefault` enables it.
    writePluginManifest(path.join(bundledRoot, "dist", "extensions", "email"), "email");
    writePluginManifest(path.join(bundledRoot, "dist", "extensions", "mcp"), "mcp");

    const applied = applyContainerConfigBootstrap({}, env);

    expect(applied?.config.plugins.allow).toEqual(["email", "mcp"]);
    expect(applied?.config.plugins.entries.mcp).toBeUndefined();
  });

  it("does not name the coding-harness channel where the image does not carry it", () => {
    writePluginManifest(path.join(bundledRoot, "dist", "extensions", "email"), "email");

    const applied = applyContainerConfigBootstrap({}, env);

    expect(applied?.config.plugins.allow).toEqual(["email"]);
  });

  it("seeds the instance's public origin and no Sidekick extension, which the gateway admits itself", () => {
    // It used to add the unpacked extension's origin too, and only that one, so
    // every tenant's list named the unpacked build and refused the store build.
    writePluginManifest(path.join(bundledRoot, "dist", "extensions", "email"), "email");

    const applied = applyContainerConfigBootstrap(
      { gateway: { controlUi: { allowedOrigins: ["https://other.example.test"] } } },
      { ...env, PLAYER_ONE_GATEWAY_PUBLIC_URL: "wss://tenant.example.test" },
    );

    expect(applied?.config.gateway.controlUi.allowedOrigins).toEqual([
      "https://other.example.test",
      "https://tenant.example.test",
    ]);
    expect(applied?.changes).toContain("updated control UI origins");
  });

  it("leaves the origin list alone when the instance has no public URL", () => {
    writePluginManifest(path.join(bundledRoot, "dist", "extensions", "email"), "email");

    const applied = applyContainerConfigBootstrap({}, env);

    expect(applied?.config.gateway.controlUi.allowedOrigins).toBeUndefined();
    expect(applied?.changes).not.toContain("updated control UI origins");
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
          load: { paths: ["/home/node/.1p/patches/team-orchestration-plugin"] },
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
    expect(applied?.changes).toContain("removed container-seeded tools.elevated (non-container host)");
    expect(applied?.changes).toContain("removed container-seeded allow entry slack (non-container host)");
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

  it("drops the retired /app/player-one-models load path the old seed wrote, and converges (R5)", () => {
    // The pre-chunk-23 seed put `<bundledRoot>/player-one-models` in plugins.load.paths;
    // the extension has been bundled under dist/extensions since chunk 11, so a
    // NEW tenant booted with a load path discovery reports as missing on every
    // boot. The generalised retired-root rule drops it exactly as it drops the
    // email root, allows the id, seeds the entries record and clears the
    // install record.
    const retiredRoot = path.join(bundledRoot, "player-one-models");
    writePluginManifest(path.join(bundledRoot, "dist", "extensions", "player-one-models"), "player-one-models");
    expect(fs.existsSync(retiredRoot)).toBe(false);

    const applied = applyContainerConfigBootstrap(
      {
        plugins: {
          load: { paths: [path.join(bundledRoot, "team-orchestration"), retiredRoot] },
          allow: ["player-one-models", "team-orchestration"],
          installs: { "player-one-models": { source: "path", sourcePath: retiredRoot } },
        },
      },
      env,
    );

    expect(applied?.config.plugins.load.paths).toEqual([]);
    expect(applied?.config.plugins.allow).toEqual(["player-one-models"]);
    expect(applied?.config.plugins.entries["player-one-models"]).toEqual({ enabled: true });
    expect(applied?.config.plugins.installs["player-one-models"]).toBeUndefined();
    expect(applied?.changes).toContain(`removed retired image-owned plugin path ${retiredRoot}`);
    expect(applied?.changes).toContain("enabled player-one-models");

    // Converged boot: the second pass over the reconciled config changes nothing.
    const again = applyContainerConfigBootstrap(applied!.config, env);
    expect(again?.changes).toEqual([]);
    expect(again?.config).toEqual(applied?.config);
  });

  it("drops the retired root an older build wrote under the plugin's old id, and keeps its records (ruling 45)", () => {
    // A tenant config the build before the rename wrote names the old root,
    // `<bundledRoot>/easy-models`, an alias of it in the state dir's
    // extensions, and keys its records by the old id. The image carries the
    // extension as player-one-models. The old paths go; the old install record
    // goes; an operator's disable under the old id is not overridden by a
    // seeded entry under the new one (validation renames the key on read).
    const oldRoot = path.join(bundledRoot, "easy-models");
    const oldAlias = path.join(root, "state", "extensions", "easy-models");
    const oldCopy = path.join(root, "copies", "models");
    writePluginManifest(oldCopy, "easy-models");
    writePluginManifest(path.join(bundledRoot, "dist", "extensions", "player-one-models"), "player-one-models");
    expect(fs.existsSync(oldRoot)).toBe(false);

    const applied = applyContainerConfigBootstrap(
      {
        plugins: {
          load: { paths: [oldRoot, oldAlias, oldCopy, userPluginRoot] },
          entries: { "easy-models": { enabled: false } },
          installs: { "easy-models": { source: "path", sourcePath: oldRoot } },
        },
      },
      env,
    );

    expect(applied?.config.plugins.load.paths).toEqual([userPluginRoot]);
    for (const stale of [oldRoot, oldAlias, oldCopy]) {
      expect(applied?.changes).toContain(`removed retired image-owned plugin path ${stale}`);
    }
    expect(applied?.config.plugins.installs["easy-models"]).toBeUndefined();
    expect(applied?.changes).toContain("removed image-owned install record easy-models");
    expect(applied?.config.plugins.entries["easy-models"]).toEqual({ enabled: false });
    expect(applied?.config.plugins.entries["player-one-models"]).toBeUndefined();
    expect(applied?.changes).not.toContain("enabled player-one-models");

    const again = applyContainerConfigBootstrap(applied!.config, env);
    expect(again?.changes).toEqual([]);
  });

  it("keeps the old root when the image still carries it under the old id", () => {
    // Control for the rule above: a root is retired only when the image no
    // longer carries it.
    const oldRoot = path.join(bundledRoot, "easy-models");
    writePluginManifest(oldRoot, "easy-models");
    writePluginManifest(path.join(bundledRoot, "dist", "extensions", "player-one-models"), "player-one-models");

    const applied = applyContainerConfigBootstrap({ plugins: { load: { paths: [oldRoot] } } }, env);

    expect(applied?.config.plugins.load.paths).toEqual([oldRoot]);
  });

  it("drops the third-party Google plugin's missing global paths and its orphaned entry by the publisher's name", () => {
    // `@alfe.ai/openclaw-google` is another publisher's npm package, a held
    // name: an image before the flip installed it globally.
    writePluginManifest(path.join(bundledRoot, "dist", "extensions", "player-one-models"), "player-one-models");
    const googlePaths = [
      "/usr/lib/node_modules/@alfe.ai/openclaw-google",
      "/usr/local/lib/node_modules/@alfe.ai/openclaw-google",
    ];

    const applied = applyContainerConfigBootstrap(
      {
        plugins: {
          load: { paths: [...googlePaths, userPluginRoot] },
          entries: { "@alfe.ai/openclaw-google": { enabled: true } },
        },
      },
      env,
    );

    expect(applied?.config.plugins.load.paths).toEqual([userPluginRoot]);
    expect(applied?.config.plugins.entries["@alfe.ai/openclaw-google"]).toBeUndefined();
    expect(applied?.changes).toContain("removed missing legacy bundled plugin paths");
    expect(applied?.changes).toContain("removed orphaned Google plugin entry");
  });

  it.each([".1p", ".easy", ".openclaw"])("drops a retired plugin's patch alias under the %s config home", (dirname) => {
    const aliases = [
      `/home/node/${dirname}/patches/team-orchestration-plugin`,
      `/home/node/${dirname}/patches/team-orchestration`,
    ];

    const applied = applyContainerConfigBootstrap(
      { plugins: { load: { paths: [...aliases, userPluginRoot] } } },
      env2NoArtefacts(),
    );

    expect(applied?.config.plugins.load.paths).toEqual([userPluginRoot]);
    for (const alias of aliases) {
      expect(applied?.changes).toContain(`removed retired plugin path ${alias}`);
    }
  });

  it("boots the chunk-23 seed shape with no retired path to drop, and allows player-one-models (R5)", () => {
    // The new seed names only /app/team-orchestration. The reconcile learns
    // player-one-models from the dist tree (the email precedent), so a fresh tenant's
    // allowlist carries it without any load path ever existing -- the gap that
    // previously left a bundled non-channel plugin behind the allowlist gate.
    writePluginManifest(path.join(bundledRoot, "dist", "extensions", "email"), "email");
    writePluginManifest(path.join(bundledRoot, "dist", "extensions", "player-one-models"), "player-one-models");

    const applied = applyContainerConfigBootstrap(
      {
        plugins: {
          load: { paths: [path.join(bundledRoot, "team-orchestration")] },
          entries: {
            "team-orchestration": { enabled: true },
            email: { enabled: true },
            "player-one-models": { enabled: true },
          },
        },
      },
      env,
    );

    expect(applied?.config.plugins.load.paths).toEqual([]);
    expect(applied?.config.plugins.allow).toEqual(["email", "player-one-models"]);
    expect(applied?.changes).toContain("completed bundled-safe plugin allowlist");
    // The chunk-23 seed named /app/team-orchestration; the flip retires that
    // path and the seeded entry in the same pass.
    expect(applied?.changes).toContain(`removed retired plugin path ${path.join(bundledRoot, "team-orchestration")}`);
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
    writePluginManifest(path.join(bundledRoot, "dist", "extensions", "player-one-models"), "player-one-models");

    const applied = applyContainerConfigBootstrap(
      {
        plugins: {
          load: {
            paths: [
              path.join(bundledRoot, "team-orchestration"),
              managedWhatsappRoot,
              path.join(bundledRoot, "player-one-models"),
            ],
          },
        },
      },
      env,
    );

    expect(applied?.config.plugins.load.paths).toEqual([managedWhatsappRoot]);
    expect(applied?.changes).toContain(
      `removed retired image-owned plugin path ${path.join(bundledRoot, "player-one-models")}`,
    );
  });

  it("keeps an explicit email disable whatever the image ships", () => {
    const bundledEmailRoot = path.join(bundledRoot, "dist", "extensions", "email");
    writePluginManifest(bundledEmailRoot, "email");

    const applied = applyContainerConfigBootstrap({ plugins: { entries: { email: { enabled: false } } } }, env);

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
    const configPath = path.join(root, "state", "1p.json");
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    const staleTeamPath = "/home/node/.1p/patches/team-orchestration-plugin";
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
      PLAYER_ONE_AGENT_FILES: "0",
      PLAYER_ONE_CONFIG_PATH: configPath,
      PLAYER_ONE_CONFIG_RECOVERY: "0",
      PLAYER_ONE_DISABLE_CONFIG_CACHE: "1",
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
    const configPath = path.join(stateDir, "1p.json");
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
            load: { paths: ["/home/node/.1p/patches/team-orchestration-plugin"] },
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
      PLAYER_ONE_AGENT_FILES: "only",
      PLAYER_ONE_CONFIG_PATH: configPath,
      PLAYER_ONE_CONFIG_RECOVERY: "0",
      PLAYER_ONE_DISABLE_CONFIG_CACHE: "1",
    };
    const logger = { info: () => {}, warn: () => {} };

    await withEnvAsync(runtimeEnv, async () => {
      const reconciled = await reconcileContainerConfigBeforePluginDiscovery({
        env: runtimeEnv,
        logger,
      });
      expect(reconciled.changed).toBe(true);

      await migrateAgentsListToFiles({
        config: {} as PlayerOneConfig,
        configPath,
        env: runtimeEnv,
        logger,
      });
    });

    const rootConfig = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    expect(rootConfig.agents.list).toBeUndefined();
    // The patch alias is retired outright (THE FLIP); nothing is appended.
    expect(rootConfig.plugins.load.paths).not.toContain(path.join(bundledRoot, "team-orchestration"));
    expect(rootConfig.plugins.load.paths).not.toContain("/home/node/.1p/patches/team-orchestration-plugin");
    for (const agent of originalAgents) {
      expect(JSON.parse(fs.readFileSync(agentFilePath(agent.id, runtimeEnv), "utf-8")).agent).toEqual(agent);
    }
    const standingBackup = JSON.parse(fs.readFileSync(path.join(stateDir, AGENTS_BACKUP_BASENAME), "utf-8"));
    expect(standingBackup.agents).toEqual(originalAgents);
  });

  it("recovers a corrupt root before securing its legacy roster and reconciling plugin discovery paths", async () => {
    const stateDir = path.join(root, "state");
    const configPath = path.join(stateDir, "1p.json");
    fs.mkdirSync(stateDir, { recursive: true });
    const originalAgents = [
      { id: "main", default: true, name: "Main" },
      { id: "helper", name: "Helper" },
    ];
    const staleTeamPath = "/home/node/.1p/patches/team-orchestration-plugin";
    const recoveredConfig = {
      agents: { list: originalAgents },
      plugins: { load: { paths: [staleTeamPath, userPluginRoot] } },
    } satisfies PlayerOneConfig;
    fs.writeFileSync(configPath, "{ definitely corrupt\n", "utf-8");
    fs.writeFileSync(`${configPath}.bak`, `${JSON.stringify(recoveredConfig, null, 2)}\n`, "utf-8");
    const runtimeEnv = {
      ...env,
      VITEST: "true",
      PLAYER_ONE_AGENT_FILES: "only",
      PLAYER_ONE_CONFIG_PATH: configPath,
      PLAYER_ONE_CONFIG_RECOVERY: "1",
      PLAYER_ONE_DISABLE_CONFIG_CACHE: "1",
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
      [...(discoverySnapshot?.config.agents?.list ?? [])].toSorted((left, right) => left.id.localeCompare(right.id)),
    ).toEqual([...originalAgents].toSorted((left, right) => left.id.localeCompare(right.id)));
    expect(discoverySnapshot?.config.plugins?.load?.paths).toEqual([userPluginRoot]);
    const diskConfig = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    expect(diskConfig.agents.list).toBeUndefined();
    expect(diskConfig.plugins.load.paths).not.toContain(staleTeamPath);
    for (const agent of originalAgents) {
      expect(JSON.parse(fs.readFileSync(agentFilePath(agent.id, runtimeEnv), "utf-8")).agent).toEqual(agent);
    }
    expect(JSON.parse(fs.readFileSync(path.join(stateDir, AGENTS_BACKUP_BASENAME), "utf-8")).agents).toEqual(
      originalAgents,
    );
  });

  it("leaves a tenant-installed load path alone, present or absent (fleet variant V2)", () => {
    // One tenant in the 0.3.177 fleet sweep carries a load path under its OWN
    // PVC state dir. It is not on any retirement list and never will be: the
    // scrubs drop what the lists NAME, never what merely fails to resolve.
    // Dropping unresolvable paths would look like a tidy fix for the same
    // outage and would silently delete a customer's plugin registration.
    const retiredRoot = path.join(bundledRoot, "player-one-models");
    writePluginManifest(path.join(bundledRoot, "dist", "extensions", "player-one-models"), "player-one-models");
    const stateDir = path.join(root, "state");
    const tenantPresent = path.join(stateDir, "plugins", "slack-mirror");
    const tenantAbsent = path.join(stateDir, "plugins", "gone-mirror");
    writePluginManifest(tenantPresent, "slack-mirror");
    expect(fs.existsSync(tenantAbsent)).toBe(false);

    const applied = applyContainerConfigBootstrap(
      {
        plugins: {
          load: { paths: [retiredRoot, tenantPresent, tenantAbsent] },
          entries: { "slack-mirror": { enabled: true, config: { keep: "byte-exact" } } },
          installs: { "slack-mirror": { source: "path", installPath: tenantPresent } },
        },
      },
      env,
    );

    // The tenant's own paths and records survive verbatim, in order, whether or
    // not the directory is there.
    expect(applied?.config.plugins.load.paths).toEqual([tenantPresent, tenantAbsent]);
    expect(applied?.config.plugins.entries["slack-mirror"]).toEqual({
      enabled: true,
      config: { keep: "byte-exact" },
    });
    expect(applied?.config.plugins.installs["slack-mirror"]).toEqual({
      source: "path",
      installPath: tenantPresent,
    });
    // Control on the same fixture: the scrub did run, and it dropped the one
    // path its list names. Without this the assertions above pass against a
    // reconcile that did nothing at all.
    expect(applied?.changes).toContain(`removed retired image-owned plugin path ${retiredRoot}`);
  });

  it("keeps a load path that reaches the dist tree through the <root>/extensions symlink (fleet variant V1)", () => {
    // Four tenants name `<root>/extensions/telegram`. The image symlinks
    // `<root>/extensions` -> `<root>/dist/extensions` (Dockerfile), so the path
    // resolves and discovery is happy. Nothing in the reconcile may rewrite or
    // drop it: `<root>/extensions` is not a quarantined discovery root (only
    // the STATE dir's `extensions/` is), and telegram is on no retirement list.
    const distExtensions = path.join(bundledRoot, "dist", "extensions");
    writePluginManifest(path.join(distExtensions, "telegram"), "telegram");
    writePluginManifest(path.join(distExtensions, "player-one-models"), "player-one-models");
    fs.symlinkSync(distExtensions, path.join(bundledRoot, "extensions"), "junction");
    const aliasPath = path.join(bundledRoot, "extensions", "telegram");
    expect(fs.existsSync(path.join(aliasPath, "1p.plugin.json"))).toBe(true);

    const retiredRoot = path.join(bundledRoot, "player-one-models");
    const applied = applyContainerConfigBootstrap({ plugins: { load: { paths: [aliasPath, retiredRoot] } } }, env);

    expect(applied?.config.plugins.load.paths).toEqual([aliasPath]);
    // Control: the scrub ran on the same fixture and took only its own row.
    expect(applied?.changes).toContain(`removed retired image-owned plugin path ${retiredRoot}`);
  });

  it("never deletes a tenant's own broken load path, and still boots degraded rather than fatal (V2, end to end)", async () => {
    // The combined shape: retired roots to drop AND a tenant path that does not
    // resolve. Two things must hold. The tenant's row is never removed from
    // disk -- the scrubs drop what their lists NAME, and the central writer
    // refuses a candidate that is still invalid, so the retirement scrub cannot
    // ride out on a config the tenant's own broken row keeps invalid. And the
    // boot is degraded, not fatal: the sanitizer drops the row in memory only.
    //
    // The cost, recorded here rather than fixed: such a tenant never converges.
    // Every boot re-attempts the scrub, the write is refused for the unrelated
    // row, and the runtime comes up with no plugin load paths at all until the
    // tenant's row is repaired. Fixing that means either indexing the missing-
    // path diagnostic or letting the writer commit a partially-invalid config,
    // and both are behaviour changes well outside a boot-ordering fix.
    const stateDir = path.join(root, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    const configPath = path.join(stateDir, "1p.json");
    const retiredRoot = path.join(bundledRoot, "player-one-models");
    const tenantAbsent = path.join(stateDir, "plugins", "gone-mirror");
    writePluginManifest(path.join(bundledRoot, "dist", "extensions", "player-one-models"), "player-one-models");
    fs.writeFileSync(
      configPath,
      `${JSON.stringify({ plugins: { load: { paths: [retiredRoot, tenantAbsent] } } }, null, 2)}\n`,
      "utf-8",
    );
    const runtimeEnv = {
      ...env,
      VITEST: "true",
      PLAYER_ONE_CONFIG_PATH: configPath,
      PLAYER_ONE_CONFIG_RECOVERY: "0",
      PLAYER_ONE_DISABLE_CONFIG_CACHE: "1",
    };

    let bootSnapshot: Awaited<ReturnType<typeof readGatewayBootConfigSnapshot>> | undefined;
    let reconciled: Awaited<ReturnType<typeof reconcileContainerConfigBeforePluginDiscovery>> | undefined;
    const warnings: string[] = [];
    await withEnvAsync(runtimeEnv, async () => {
      reconciled = await reconcileContainerConfigBeforePluginDiscovery({
        env: runtimeEnv,
        logger: { info: () => {}, warn: (message) => warnings.push(message) },
      });
      bootSnapshot = await readGatewayBootConfigSnapshot();
    });

    // The write is refused because the candidate is STILL invalid for the
    // tenant's row, and the reconcile defers loudly instead of forcing it.
    expect(reconciled?.changed).toBe(false);
    expect(reconciled?.reason).toBe("write-failed");
    expect(warnings.join("\n")).toContain("container config reconciliation deferred");

    const persisted = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    expect(persisted.plugins.load.paths).toEqual([retiredRoot, tenantAbsent]);
    // Degraded, not fatal: the boot drops the unresolvable row in memory only.
    expect(bootSnapshot?.valid).toBe(true);
    expect(bootSnapshot?.sanitized).toBe(true);
    // And it drops it COARSELY: validation reports the missing path at
    // `plugins.load.paths` with no index, so the sanitizer deletes the whole
    // array for that boot rather than the one row. Pinned as the current truth,
    // not endorsed -- a tenant with one dead path and one live one loses both
    // until the dead row is fixed. Narrowing it means indexing the diagnostic in
    // config/validation.ts, which is a behaviour change of its own.
    expect(bootSnapshot?.droppedPaths).toContain("plugins.load.paths");
    expect(bootSnapshot?.config.plugins?.load?.paths).toBeUndefined();
  });

  it("orders boot recovery, agent migration, and container reconciliation before plugin loading", () => {
    const serverSource = fs.readFileSync(path.join(import.meta.dirname, "..", "gateway", "server.impl.ts"), "utf-8");
    const recoveryIndex = serverSource.indexOf("configSnapshot = await readGatewayBootConfigSnapshot()");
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

/**
 * The bundled-channel-safe allowlist rule (#77), pinned against the module
 * that owns it.
 *
 * Writing `plugins.allow` from discovery alone turns the runtime's allowlist
 * gate ON, and a bundled channel (telegram, discord, slack, ...) is compiled
 * into the core dist with no manifest, so discovery never sees it and the gate
 * drops it: telegram inbound dies silently, no error, no crash, the provider
 * simply never registers. The rule folds operator-enabled channel ids back in.
 *
 * These six cases came from the plugin package's `plugins-allow.mjs`, an extraction
 * of the container pre-flight that owned the rule until 4f3c062c7 (2026-08-19)
 * moved it here. The module became dead code that day and only its own test
 * kept it alive; the module went with the plugin directory and the cases
 * followed the rule to its owner.
 */
describe("the bundled-safe plugin allowlist (#77)", () => {
  const enabled = (...ids: string[]) => Object.fromEntries(ids.map((id) => [id, { enabled: true }]));

  /** A container whose bundled artefact is the email extension. */
  function containerWithEmail(): void {
    writePluginManifest(path.join(bundledRoot, "dist", "extensions", "email"), "email");
  }

  it("keeps an operator-enabled bundled channel in the rebuilt allow list", () => {
    containerWithEmail();
    const applied = applyContainerConfigBootstrap(
      { plugins: { load: { paths: [] }, allow: ["player-one-models"] }, channels: enabled("telegram") },
      env,
    );

    expect(applied?.config.plugins.allow).toEqual(["email", "player-one-models", "telegram"]);
    expect(applied?.changes).toContain("completed bundled-safe plugin allowlist");
  });

  it("only adds channels whose enabled === true", () => {
    containerWithEmail();
    const applied = applyContainerConfigBootstrap(
      {
        plugins: { load: { paths: [] }, allow: ["player-one-models"] },
        channels: { telegram: { enabled: true }, discord: { enabled: false }, slack: {} },
      },
      env,
    );

    expect(applied?.config.plugins.allow).toContain("telegram");
    expect(applied?.config.plugins.allow).not.toContain("discord");
    expect(applied?.config.plugins.allow).not.toContain("slack");
  });

  it("re-adds a channel an existing allow list omits", () => {
    // The gate is already on and the list does not name telegram; the pass
    // must put it back rather than leave the channel gated out.
    containerWithEmail();
    const applied = applyContainerConfigBootstrap(
      { plugins: { load: { paths: [] }, allow: ["player-one-models"] }, channels: enabled("telegram") },
      env,
    );

    expect(applied?.config.plugins.allow).toContain("telegram");
    expect(applied?.config.plugins.allow).toContain("player-one-models");
  });

  it("never creates an allow list from thin air", () => {
    // Enabled channels alone must never switch the gate on: an allow list that
    // appears out of nowhere gates out everything it does not name.
    //
    // The original rule guarded this with an empty-discovery call. In this
    // module that input is unreachable: every artefact that makes the pass a
    // CONTAINER pass (a bundled root, whatsapp, a bundled extension) is itself
    // a discovered id, so discovery is never empty where the completion runs.
    // The reachable boundary is the other side of it -- a host with no bundled
    // artefacts at all -- and there the pass must not qualify.
    const config = { plugins: { load: { paths: [] } }, channels: enabled("telegram") };
    expect(applyContainerConfigBootstrap(structuredClone(config), env2NoArtefacts())).toBeNull();

    // Control: the same config in a container DOES gain an allow list, so the
    // case above cannot be passing because the fixture is inert.
    writePluginManifest(path.join(bundledRoot, "dist", "extensions", "whatsapp"), "whatsapp");
    const inContainer = applyContainerConfigBootstrap(structuredClone(config), env);
    expect(inContainer?.config.plugins.allow).toEqual(["telegram", "whatsapp"]);
  });

  it("never removes an operator-added id", () => {
    containerWithEmail();
    const applied = applyContainerConfigBootstrap(
      {
        plugins: { load: { paths: [] }, allow: ["operator-custom", "player-one-models"] },
        channels: enabled("telegram"),
      },
      env,
    );

    expect(applied?.config.plugins.allow).toContain("operator-custom");
  });

  it("is sorted, de-duplicated and idempotent", () => {
    containerWithEmail();
    const first = applyContainerConfigBootstrap(
      { plugins: { load: { paths: [] }, allow: ["telegram", "player-one-models"] }, channels: enabled("telegram") },
      env,
    );
    expect(first?.config.plugins.allow).toEqual(["email", "player-one-models", "telegram"]);

    const second = applyContainerConfigBootstrap(first?.config as PlayerOneConfig, env);
    expect(second?.config.plugins.allow).toEqual(first?.config.plugins.allow);
    expect(second?.changes).not.toContain("completed bundled-safe plugin allowlist");
  });
});
