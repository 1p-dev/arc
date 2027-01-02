import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isOptionalAddonId, OPTIONAL_ADDON_IDS } from "../canon/optional-addons.js";
import { BUNDLED_PLUGIN_METADATA, type GeneratedBundledPluginMetadata } from "./bundled-plugin-metadata.js";
import { clearPluginDiscoveryCache, discoverPlayerOnePlugins } from "./discovery.js";
import { cleanupTrackedTempDirs, makeTrackedTempDir, mkdirSafeDir } from "./test-helpers/fs-fixtures.js";

const tempDirs: string[] = [];

function makeTempDir() {
  return makeTrackedTempDir("player-one-plugins", tempDirs);
}

const mkdirSafe = mkdirSafeDir;

function normalizePathForAssertion(value: string | undefined): string | undefined {
  if (!value) {
    return value;
  }
  return value.replace(/\\/g, "/");
}

function hasDiagnosticSourceSuffix(diagnostics: Array<{ source?: string }>, suffix: string): boolean {
  const normalizedSuffix = normalizePathForAssertion(suffix);
  return diagnostics.some((entry) => normalizePathForAssertion(entry.source)?.endsWith(normalizedSuffix ?? suffix));
}

function buildDiscoveryEnv(stateDir: string): NodeJS.ProcessEnv {
  return {
    PLAYER_ONE_STATE_DIR: stateDir,
    PLAYER_ONE_HOME: undefined,
    PLAYER_ONE_BUNDLED_PLUGINS_DIR: "/nonexistent/bundled/plugins",
  };
}

async function discoverWithStateDir(stateDir: string, params: Parameters<typeof discoverPlayerOnePlugins>[0]) {
  return discoverPlayerOnePlugins({ ...params, env: buildDiscoveryEnv(stateDir) });
}

function writePluginPackageManifest(params: { packageDir: string; packageName: string; extensions: string[] }) {
  fs.writeFileSync(
    path.join(params.packageDir, "package.json"),
    JSON.stringify({
      name: params.packageName,
      "player-one": { extensions: params.extensions },
    }),
    "utf-8",
  );
}

function expectEscapesPackageDiagnostic(diagnostics: Array<{ message: string }>) {
  expect(diagnostics.some((entry) => entry.message.includes("escapes package directory"))).toBe(true);
}

afterEach(() => {
  clearPluginDiscoveryCache();
  cleanupTrackedTempDirs(tempDirs);
});

describe("discoverPlayerOnePlugins", () => {
  it("discovers global and workspace extensions", async () => {
    const stateDir = makeTempDir();
    const workspaceDir = path.join(stateDir, "workspace");

    const globalExt = path.join(stateDir, "extensions");
    mkdirSafe(globalExt);
    fs.writeFileSync(path.join(globalExt, "alpha.ts"), "export default function () {}", "utf-8");

    const workspaceExt = path.join(workspaceDir, ".1p", "extensions");
    mkdirSafe(workspaceExt);
    fs.writeFileSync(path.join(workspaceExt, "beta.ts"), "export default function () {}", "utf-8");

    const { candidates } = await discoverWithStateDir(stateDir, { workspaceDir });

    const ids = candidates.map((c) => c.idHint);
    expect(ids).toContain("alpha");
    expect(ids).toContain("beta");
  });

  it("resolves tilde workspace dirs against the provided env", () => {
    const stateDir = makeTempDir();
    const homeDir = makeTempDir();
    const workspaceRoot = path.join(homeDir, "workspace");
    const workspaceExt = path.join(workspaceRoot, ".1p", "extensions");
    mkdirSafe(workspaceExt);
    fs.writeFileSync(path.join(workspaceExt, "tilde-workspace.ts"), "export default {}", "utf-8");

    const result = discoverPlayerOnePlugins({
      workspaceDir: "~/workspace",
      env: {
        ...buildDiscoveryEnv(stateDir),
        HOME: homeDir,
      },
    });

    expect(result.candidates.some((candidate) => candidate.idHint === "tilde-workspace")).toBe(true);
  });

  it("ignores backup and disabled plugin directories in scanned roots", async () => {
    const stateDir = makeTempDir();
    const globalExt = path.join(stateDir, "extensions");
    mkdirSafe(globalExt);

    const backupDir = path.join(globalExt, "feishu.backup-20260222");
    mkdirSafe(backupDir);
    fs.writeFileSync(path.join(backupDir, "index.ts"), "export default function () {}", "utf-8");

    const disabledDir = path.join(globalExt, "telegram.disabled.20260222");
    mkdirSafe(disabledDir);
    fs.writeFileSync(path.join(disabledDir, "index.ts"), "export default function () {}", "utf-8");

    const bakDir = path.join(globalExt, "discord.bak");
    mkdirSafe(bakDir);
    fs.writeFileSync(path.join(bakDir, "index.ts"), "export default function () {}", "utf-8");

    const liveDir = path.join(globalExt, "live");
    mkdirSafe(liveDir);
    fs.writeFileSync(path.join(liveDir, "index.ts"), "export default function () {}", "utf-8");

    const { candidates } = await discoverWithStateDir(stateDir, {});

    const ids = candidates.map((candidate) => candidate.idHint);
    expect(ids).toContain("live");
    expect(ids).not.toContain("feishu.backup-20260222");
    expect(ids).not.toContain("telegram.disabled.20260222");
    expect(ids).not.toContain("discord.bak");
  });

  it("loads package extension packs", async () => {
    const stateDir = makeTempDir();
    const globalExt = path.join(stateDir, "extensions", "pack");
    mkdirSafe(path.join(globalExt, "src"));

    writePluginPackageManifest({
      packageDir: globalExt,
      packageName: "pack",
      extensions: ["./src/one.ts", "./src/two.ts"],
    });
    fs.writeFileSync(path.join(globalExt, "src", "one.ts"), "export default function () {}", "utf-8");
    fs.writeFileSync(path.join(globalExt, "src", "two.ts"), "export default function () {}", "utf-8");

    const { candidates } = await discoverWithStateDir(stateDir, {});

    const ids = candidates.map((c) => c.idHint);
    expect(ids).toContain("pack/one");
    expect(ids).toContain("pack/two");
  });

  it("derives unscoped ids for scoped packages", async () => {
    const stateDir = makeTempDir();
    const globalExt = path.join(stateDir, "extensions", "voice-call-pack");
    mkdirSafe(path.join(globalExt, "src"));

    writePluginPackageManifest({
      packageDir: globalExt,
      packageName: "@1p-dev/voice-call",
      extensions: ["./src/index.ts"],
    });
    fs.writeFileSync(path.join(globalExt, "src", "index.ts"), "export default function () {}", "utf-8");

    const { candidates } = await discoverWithStateDir(stateDir, {});

    const ids = candidates.map((c) => c.idHint);
    expect(ids).toContain("voice-call");
  });

  it("strips provider suffixes from package-derived ids", async () => {
    const stateDir = makeTempDir();
    const globalExt = path.join(stateDir, "extensions", "ollama-provider-pack");
    mkdirSafe(path.join(globalExt, "src"));

    writePluginPackageManifest({
      packageDir: globalExt,
      packageName: "@1p-dev/ollama-provider",
      extensions: ["./src/index.ts"],
    });
    fs.writeFileSync(path.join(globalExt, "src", "index.ts"), "export default function () {}", "utf-8");

    const { candidates } = await discoverWithStateDir(stateDir, {});

    const ids = candidates.map((c) => c.idHint);
    expect(ids).toContain("ollama");
    expect(ids).not.toContain("ollama-provider");
  });

  it("normalizes bundled speech package ids to canonical plugin ids", async () => {
    const stateDir = makeTempDir();
    const extensionsDir = path.join(stateDir, "extensions");
    const elevenlabsDir = path.join(extensionsDir, "elevenlabs-speech-pack");
    const microsoftDir = path.join(extensionsDir, "microsoft-speech-pack");

    mkdirSafe(path.join(elevenlabsDir, "src"));
    mkdirSafe(path.join(microsoftDir, "src"));

    writePluginPackageManifest({
      packageDir: elevenlabsDir,
      packageName: "@1p-dev/elevenlabs-speech",
      extensions: ["./src/index.ts"],
    });
    writePluginPackageManifest({
      packageDir: microsoftDir,
      packageName: "@1p-dev/microsoft-speech",
      extensions: ["./src/index.ts"],
    });

    fs.writeFileSync(path.join(elevenlabsDir, "src", "index.ts"), "export default function () {}", "utf-8");
    fs.writeFileSync(path.join(microsoftDir, "src", "index.ts"), "export default function () {}", "utf-8");

    const { candidates } = await discoverWithStateDir(stateDir, {});

    const ids = candidates.map((c) => c.idHint);
    expect(ids).toContain("elevenlabs");
    expect(ids).toContain("microsoft");
    expect(ids).not.toContain("elevenlabs-speech");
    expect(ids).not.toContain("microsoft-speech");
  });

  it("treats configured directory paths as plugin packages", async () => {
    const stateDir = makeTempDir();
    const packDir = path.join(stateDir, "packs", "demo-plugin-dir");
    mkdirSafe(packDir);

    writePluginPackageManifest({
      packageDir: packDir,
      packageName: "@1p-dev/demo-plugin-dir",
      extensions: ["./index.js"],
    });
    fs.writeFileSync(path.join(packDir, "index.js"), "module.exports = {}", "utf-8");

    const { candidates } = await discoverWithStateDir(stateDir, { extraPaths: [packDir] });

    const ids = candidates.map((c) => c.idHint);
    expect(ids).toContain("demo-plugin-dir");
  });

  it("auto-detects Codex bundles as bundle candidates", async () => {
    const stateDir = makeTempDir();
    const bundleDir = path.join(stateDir, "extensions", "sample-bundle");
    mkdirSafe(path.join(bundleDir, ".codex-plugin"));
    mkdirSafe(path.join(bundleDir, "skills"));
    fs.writeFileSync(
      path.join(bundleDir, ".codex-plugin", "plugin.json"),
      JSON.stringify({
        name: "Sample Bundle",
        skills: "skills",
      }),
      "utf-8",
    );

    const { candidates } = await discoverWithStateDir(stateDir, {});
    const bundle = candidates.find((candidate) => candidate.idHint === "sample-bundle");

    expect(bundle).toBeDefined();
    expect(bundle?.idHint).toBe("sample-bundle");
    expect(bundle?.format).toBe("bundle");
    expect(bundle?.bundleFormat).toBe("codex");
    expect(bundle?.source).toBe(bundleDir);
    expect(normalizePathForAssertion(bundle?.rootDir)).toBe(normalizePathForAssertion(fs.realpathSync(bundleDir)));
  });

  it("auto-detects manifestless Claude bundles from the default layout", async () => {
    const stateDir = makeTempDir();
    const bundleDir = path.join(stateDir, "extensions", "claude-bundle");
    mkdirSafe(path.join(bundleDir, "commands"));
    fs.writeFileSync(path.join(bundleDir, "settings.json"), '{"hideThinkingBlock":true}', "utf-8");

    const { candidates } = await discoverWithStateDir(stateDir, {});
    const bundle = candidates.find((candidate) => candidate.idHint === "claude-bundle");

    expect(bundle).toBeDefined();
    expect(bundle?.format).toBe("bundle");
    expect(bundle?.bundleFormat).toBe("claude");
    expect(bundle?.source).toBe(bundleDir);
  });

  it("auto-detects Cursor bundles as bundle candidates", async () => {
    const stateDir = makeTempDir();
    const bundleDir = path.join(stateDir, "extensions", "cursor-bundle");
    mkdirSafe(path.join(bundleDir, ".cursor-plugin"));
    mkdirSafe(path.join(bundleDir, ".cursor", "commands"));
    fs.writeFileSync(
      path.join(bundleDir, ".cursor-plugin", "plugin.json"),
      JSON.stringify({
        name: "Cursor Bundle",
      }),
      "utf-8",
    );

    const { candidates } = await discoverWithStateDir(stateDir, {});
    const bundle = candidates.find((candidate) => candidate.idHint === "cursor-bundle");

    expect(bundle).toBeDefined();
    expect(bundle?.format).toBe("bundle");
    expect(bundle?.bundleFormat).toBe("cursor");
    expect(bundle?.source).toBe(bundleDir);
  });

  it("falls back to legacy index discovery when a scanned bundle sidecar is malformed", async () => {
    const stateDir = makeTempDir();
    const pluginDir = path.join(stateDir, "extensions", "legacy-with-bad-bundle");
    mkdirSafe(path.join(pluginDir, ".claude-plugin"));
    fs.writeFileSync(path.join(pluginDir, "index.ts"), "export default {}", "utf-8");
    fs.writeFileSync(path.join(pluginDir, ".claude-plugin", "plugin.json"), "{", "utf-8");

    const result = await discoverWithStateDir(stateDir, {});
    const legacy = result.candidates.find((candidate) => candidate.idHint === "legacy-with-bad-bundle");

    expect(legacy).toBeDefined();
    expect(legacy?.format).toBe("player-one");
    expect(hasDiagnosticSourceSuffix(result.diagnostics, ".claude-plugin/plugin.json")).toBe(true);
  });

  it("falls back to legacy index discovery for configured paths with malformed bundle sidecars", async () => {
    const stateDir = makeTempDir();
    const pluginDir = path.join(stateDir, "plugins", "legacy-with-bad-bundle");
    mkdirSafe(path.join(pluginDir, ".codex-plugin"));
    fs.writeFileSync(path.join(pluginDir, "index.ts"), "export default {}", "utf-8");
    fs.writeFileSync(path.join(pluginDir, ".codex-plugin", "plugin.json"), "{", "utf-8");

    const result = await discoverWithStateDir(stateDir, {
      extraPaths: [pluginDir],
    });
    const legacy = result.candidates.find((candidate) => candidate.idHint === "legacy-with-bad-bundle");

    expect(legacy).toBeDefined();
    expect(legacy?.format).toBe("player-one");
    expect(hasDiagnosticSourceSuffix(result.diagnostics, ".codex-plugin/plugin.json")).toBe(true);
  });

  it("blocks extension entries that escape package directory", async () => {
    const stateDir = makeTempDir();
    const globalExt = path.join(stateDir, "extensions", "escape-pack");
    const outside = path.join(stateDir, "outside.js");
    mkdirSafe(globalExt);

    writePluginPackageManifest({
      packageDir: globalExt,
      packageName: "@1p-dev/escape-pack",
      extensions: ["../../outside.js"],
    });
    fs.writeFileSync(outside, "export default function () {}", "utf-8");

    const result = await discoverWithStateDir(stateDir, {});

    expect(result.candidates).toHaveLength(0);
    expectEscapesPackageDiagnostic(result.diagnostics);
  });

  it("skips missing package extension entries without escape diagnostics", async () => {
    const stateDir = makeTempDir();
    const globalExt = path.join(stateDir, "extensions", "missing-entry-pack");
    mkdirSafe(globalExt);

    writePluginPackageManifest({
      packageDir: globalExt,
      packageName: "@1p-dev/missing-entry-pack",
      extensions: ["./missing.ts"],
    });

    const result = await discoverWithStateDir(stateDir, {});

    expect(result.candidates).toHaveLength(0);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects package extension entries that escape via symlink", async () => {
    const stateDir = makeTempDir();
    const globalExt = path.join(stateDir, "extensions", "pack");
    const outsideDir = path.join(stateDir, "outside");
    const linkedDir = path.join(globalExt, "linked");
    mkdirSafe(globalExt);
    mkdirSafe(outsideDir);
    fs.writeFileSync(path.join(outsideDir, "escape.ts"), "export default {}", "utf-8");
    try {
      fs.symlinkSync(outsideDir, linkedDir, process.platform === "win32" ? "junction" : "dir");
    } catch {
      return;
    }

    writePluginPackageManifest({
      packageDir: globalExt,
      packageName: "@1p-dev/pack",
      extensions: ["./linked/escape.ts"],
    });

    const { candidates, diagnostics } = await discoverWithStateDir(stateDir, {});

    expect(candidates.some((candidate) => candidate.idHint === "pack")).toBe(false);
    expectEscapesPackageDiagnostic(diagnostics);
  });

  it("rejects package extension entries that are hardlinked aliases", async () => {
    if (process.platform === "win32") {
      return;
    }
    const stateDir = makeTempDir();
    const globalExt = path.join(stateDir, "extensions", "pack");
    const outsideDir = path.join(stateDir, "outside");
    const outsideFile = path.join(outsideDir, "escape.ts");
    const linkedFile = path.join(globalExt, "escape.ts");
    mkdirSafe(globalExt);
    mkdirSafe(outsideDir);
    fs.writeFileSync(outsideFile, "export default {}", "utf-8");
    try {
      fs.linkSync(outsideFile, linkedFile);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EXDEV") {
        return;
      }
      throw err;
    }

    writePluginPackageManifest({
      packageDir: globalExt,
      packageName: "@1p-dev/pack",
      extensions: ["./escape.ts"],
    });

    const { candidates, diagnostics } = await discoverWithStateDir(stateDir, {});

    expect(candidates.some((candidate) => candidate.idHint === "pack")).toBe(false);
    expectEscapesPackageDiagnostic(diagnostics);
  });

  it("ignores package manifests that are hardlinked aliases", async () => {
    if (process.platform === "win32") {
      return;
    }
    const stateDir = makeTempDir();
    const globalExt = path.join(stateDir, "extensions", "pack");
    const outsideDir = path.join(stateDir, "outside");
    const outsideManifest = path.join(outsideDir, "package.json");
    const linkedManifest = path.join(globalExt, "package.json");
    mkdirSafe(globalExt);
    mkdirSafe(outsideDir);
    fs.writeFileSync(path.join(globalExt, "entry.ts"), "export default {}", "utf-8");
    fs.writeFileSync(
      outsideManifest,
      JSON.stringify({
        name: "@1p-dev/pack",
        "player-one": { extensions: ["./entry.ts"] },
      }),
      "utf-8",
    );
    try {
      fs.linkSync(outsideManifest, linkedManifest);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EXDEV") {
        return;
      }
      throw err;
    }

    const { candidates } = await discoverWithStateDir(stateDir, {});

    expect(candidates.some((candidate) => candidate.idHint === "pack")).toBe(false);
  });

  it.runIf(process.platform !== "win32")("blocks world-writable plugin paths", async () => {
    const stateDir = makeTempDir();
    const globalExt = path.join(stateDir, "extensions");
    mkdirSafe(globalExt);
    const pluginPath = path.join(globalExt, "world-open.ts");
    fs.writeFileSync(pluginPath, "export default function () {}", "utf-8");
    fs.chmodSync(pluginPath, 0o777);

    const result = await discoverWithStateDir(stateDir, {});

    expect(result.candidates).toHaveLength(0);
    expect(result.diagnostics.some((diag) => diag.message.includes("world-writable path"))).toBe(true);
  });

  it.runIf(process.platform !== "win32")("repairs world-writable bundled plugin dirs before loading them", async () => {
    const stateDir = makeTempDir();
    const bundledDir = path.join(stateDir, "bundled");
    const packDir = path.join(bundledDir, "demo-pack");
    mkdirSafe(packDir);
    fs.writeFileSync(path.join(packDir, "index.ts"), "export default function () {}", "utf-8");
    fs.chmodSync(packDir, 0o777);

    const result = discoverPlayerOnePlugins({
      env: {
        ...process.env,
        PLAYER_ONE_STATE_DIR: stateDir,
        PLAYER_ONE_BUNDLED_PLUGINS_DIR: bundledDir,
      },
    });

    expect(result.candidates.some((candidate) => candidate.idHint === "demo-pack")).toBe(true);
    expect(
      result.diagnostics.some((diag) => diag.source === packDir && diag.message.includes("world-writable path")),
    ).toBe(false);
    expect(fs.statSync(packDir).mode & 0o777).toBe(0o755);
  });

  it.runIf(process.platform !== "win32" && typeof process.getuid === "function")(
    "blocks suspicious ownership when uid mismatch is detected",
    async () => {
      const stateDir = makeTempDir();
      const globalExt = path.join(stateDir, "extensions");
      mkdirSafe(globalExt);
      fs.writeFileSync(path.join(globalExt, "owner-mismatch.ts"), "export default function () {}", "utf-8");

      const actualUid = (process as NodeJS.Process & { getuid: () => number }).getuid();
      const result = await discoverWithStateDir(stateDir, { ownershipUid: actualUid + 1 });
      const shouldBlockForMismatch = actualUid !== 0;
      expect(result.candidates).toHaveLength(shouldBlockForMismatch ? 0 : 1);
      expect(result.diagnostics.some((diag) => diag.message.includes("suspicious ownership"))).toBe(
        shouldBlockForMismatch,
      );
    },
  );

  it.runIf(process.platform !== "win32" && typeof process.getuid === "function")(
    "warns once about running as root inside a container without calling loaded bundled plugins blocked",
    () => {
      const actualUid = process.getuid?.();
      if (actualUid === undefined || actualUid === 0) {
        return;
      }

      const stateDir = makeTempDir();
      const bundledDir = path.join(stateDir, "bundled");
      const bundledExtDir = path.join(bundledDir, "demo-bundled");
      mkdirSafe(bundledExtDir);
      fs.writeFileSync(path.join(bundledExtDir, "index.js"), "export default function () {}", "utf-8");

      const result = discoverPlayerOnePlugins({
        extraPaths: [bundledExtDir],
        ownershipUid: 0,
        env: {
          ...buildDiscoveryEnv(stateDir),
          PLAYER_ONE_BUNDLED_PLUGINS_DIR: bundledDir,
          PLAYER_ONE_DEPLOY: "compose",
        },
      });

      const bundledMatches = result.candidates.filter((candidate) => candidate.idHint === "demo-bundled");
      expect(bundledMatches).toHaveLength(1);
      expect(bundledMatches[0]?.origin).toBe("bundled");
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]?.level).toBe("warn");
      expect(result.diagnostics[0]?.message).toBe(
        "running as root inside the container; run container commands as node (e.g. -u node) so plugin ownership matches",
      );
    },
  );

  it.runIf(process.platform !== "win32" && typeof process.getuid === "function")(
    "names truly skipped non-root-owned plugins when running as root inside a container",
    () => {
      const actualUid = process.getuid?.();
      if (actualUid === undefined || actualUid === 0) {
        return;
      }

      const stateDir = makeTempDir();
      const bundledDir = path.join(stateDir, "bundled");
      const bundledExtDir = path.join(bundledDir, "demo-bundled");
      mkdirSafe(bundledExtDir);
      fs.writeFileSync(path.join(bundledExtDir, "index.js"), "export default function () {}", "utf-8");

      const globalExt = path.join(stateDir, "extensions");
      mkdirSafe(globalExt);
      const customFile = path.join(globalExt, "custom.ts");
      fs.writeFileSync(customFile, "export default function () {}", "utf-8");

      const result = discoverPlayerOnePlugins({
        extraPaths: [bundledExtDir],
        ownershipUid: 0,
        env: {
          ...buildDiscoveryEnv(stateDir),
          PLAYER_ONE_BUNDLED_PLUGINS_DIR: bundledDir,
          PLAYER_ONE_DEPLOY: "compose",
        },
      });

      const bundledMatches = result.candidates.filter((candidate) => candidate.idHint === "demo-bundled");
      expect(bundledMatches).toHaveLength(1);
      expect(bundledMatches[0]?.origin).toBe("bundled");
      expect(result.candidates.some((candidate) => candidate.idHint === "custom")).toBe(false);
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]?.level).toBe("warn");
      expect(result.diagnostics[0]?.message).toBe(
        `running as root inside the container; skipped plugins not owned by root: ${customFile}. Run container commands as node (e.g. -u node).`,
      );
      expect(result.diagnostics[0]?.message).not.toContain("demo-bundled");
    },
  );

  it.runIf(process.platform !== "win32" && typeof process.getuid === "function")(
    "still calls candidates blocked for non-root uid mismatch or world-writable paths inside a container",
    () => {
      const actualUid = process.getuid?.();
      if (actualUid === undefined || actualUid === 0) {
        return;
      }

      const stateDir = makeTempDir();
      const globalExt = path.join(stateDir, "extensions");
      mkdirSafe(globalExt);
      fs.writeFileSync(path.join(globalExt, "owner-mismatch.ts"), "export default function () {}", "utf-8");

      const mismatch = discoverPlayerOnePlugins({
        ownershipUid: actualUid + 1,
        env: {
          ...buildDiscoveryEnv(stateDir),
          PLAYER_ONE_DEPLOY: "compose",
        },
      });
      expect(mismatch.candidates).toHaveLength(0);
      expect(
        mismatch.diagnostics.some((diag) => diag.message.includes("blocked plugin candidate: suspicious ownership")),
      ).toBe(true);

      const worldWritableDir = path.join(stateDir, "world-writable-plugin");
      mkdirSafe(worldWritableDir);
      fs.writeFileSync(path.join(worldWritableDir, "index.ts"), "export default function () {}", "utf-8");
      fs.chmodSync(worldWritableDir, 0o777);

      const writable = discoverPlayerOnePlugins({
        extraPaths: [worldWritableDir],
        ownershipUid: 0,
        env: {
          ...buildDiscoveryEnv(stateDir),
          PLAYER_ONE_DEPLOY: "compose",
        },
      });
      expect(writable.candidates).toHaveLength(0);
      expect(
        writable.diagnostics.some((diag) => diag.message.includes("blocked plugin candidate: world-writable path")),
      ).toBe(true);
    },
  );

  it.runIf(
    process.platform !== "win32" &&
      typeof process.getuid === "function" &&
      !fs.existsSync("/.dockerenv") &&
      !fs.existsSync("/run/.containerenv"),
  )("keeps suspicious ownership wording when running as root outside a container", () => {
    const actualUid = process.getuid?.();
    if (actualUid === undefined || actualUid === 0) {
      return;
    }

    const stateDir = makeTempDir();
    const globalExt = path.join(stateDir, "extensions");
    mkdirSafe(globalExt);
    fs.writeFileSync(path.join(globalExt, "host-plugin.ts"), "export default function () {}", "utf-8");

    const result = discoverPlayerOnePlugins({
      ownershipUid: 0,
      env: buildDiscoveryEnv(stateDir),
    });
    expect(result.candidates).toHaveLength(0);
    expect(
      result.diagnostics.some((diag) => diag.message.includes("blocked plugin candidate: suspicious ownership")),
    ).toBe(true);
    expect(result.diagnostics.some((diag) => diag.message.includes("-u node"))).toBe(false);
  });

  it("reuses discovery results from cache until cleared", async () => {
    const stateDir = makeTempDir();
    const globalExt = path.join(stateDir, "extensions");
    mkdirSafe(globalExt);
    const pluginPath = path.join(globalExt, "cached.ts");
    fs.writeFileSync(pluginPath, "export default function () {}", "utf-8");

    const first = discoverPlayerOnePlugins({
      env: {
        ...buildDiscoveryEnv(stateDir),
        PLAYER_ONE_PLUGIN_DISCOVERY_CACHE_MS: "5000",
      },
    });
    expect(first.candidates.some((candidate) => candidate.idHint === "cached")).toBe(true);

    fs.rmSync(pluginPath, { force: true });

    const second = discoverPlayerOnePlugins({
      env: {
        ...buildDiscoveryEnv(stateDir),
        PLAYER_ONE_PLUGIN_DISCOVERY_CACHE_MS: "5000",
      },
    });
    expect(second.candidates.some((candidate) => candidate.idHint === "cached")).toBe(true);

    clearPluginDiscoveryCache();

    const third = discoverPlayerOnePlugins({
      env: {
        ...buildDiscoveryEnv(stateDir),
        PLAYER_ONE_PLUGIN_DISCOVERY_CACHE_MS: "5000",
      },
    });
    expect(third.candidates.some((candidate) => candidate.idHint === "cached")).toBe(false);
  });

  it("shares one cached discovery across workspaces without an extensions dir", () => {
    const stateDir = makeTempDir();
    const globalExt = path.join(stateDir, "extensions");
    mkdirSafe(globalExt);
    fs.writeFileSync(path.join(globalExt, "alpha.ts"), "export default function () {}", "utf-8");
    const workspaceA = path.join(stateDir, "workspace-a");
    const workspaceB = path.join(stateDir, "workspace-b");
    mkdirSafe(workspaceA);
    mkdirSafe(workspaceB);

    const env = {
      ...buildDiscoveryEnv(stateDir),
      PLAYER_ONE_PLUGIN_DISCOVERY_CACHE_MS: "5000",
    };
    const first = discoverPlayerOnePlugins({ workspaceDir: workspaceA, env });
    const second = discoverPlayerOnePlugins({ workspaceDir: workspaceB, env });

    // Neither workspace has .1p/extensions, so the discovery result is
    // workspace-independent: both calls must resolve to the SAME cache entry
    // (the boot-time per-agent skill/watcher train previously missed once per
    // workspace and paid a full plugin scan each time).
    expect(second).toBe(first);
    expect(first.candidates.some((candidate) => candidate.idHint === "alpha")).toBe(true);
    // The shared entry must not leak the first caller's workspace stamp.
    expect(first.candidates.every((candidate) => candidate.workspaceDir === undefined)).toBe(true);
  });

  it("keeps a separate cache entry for a workspace with an extensions dir", () => {
    const stateDir = makeTempDir();
    const globalExt = path.join(stateDir, "extensions");
    mkdirSafe(globalExt);
    fs.writeFileSync(path.join(globalExt, "alpha.ts"), "export default function () {}", "utf-8");
    const plainWorkspace = path.join(stateDir, "workspace-plain");
    mkdirSafe(plainWorkspace);
    const pluginWorkspace = path.join(stateDir, "workspace-plugins");
    const pluginWorkspaceExt = path.join(pluginWorkspace, ".1p", "extensions");
    mkdirSafe(pluginWorkspaceExt);
    fs.writeFileSync(path.join(pluginWorkspaceExt, "gamma.ts"), "export default function () {}", "utf-8");

    const env = {
      ...buildDiscoveryEnv(stateDir),
      PLAYER_ONE_PLUGIN_DISCOVERY_CACHE_MS: "5000",
    };
    const plain = discoverPlayerOnePlugins({ workspaceDir: plainWorkspace, env });
    const withPlugins = discoverPlayerOnePlugins({ workspaceDir: pluginWorkspace, env });

    expect(withPlugins).not.toBe(plain);
    expect(plain.candidates.some((candidate) => candidate.idHint === "gamma")).toBe(false);
    expect(withPlugins.candidates.some((candidate) => candidate.idHint === "gamma")).toBe(true);
    const gamma = withPlugins.candidates.find((candidate) => candidate.idHint === "gamma");
    expect(gamma?.workspaceDir).toBe(pluginWorkspace);
  });

  it("does not reuse discovery results across env root changes", () => {
    const stateDirA = makeTempDir();
    const stateDirB = makeTempDir();
    const globalExtA = path.join(stateDirA, "extensions");
    const globalExtB = path.join(stateDirB, "extensions");
    mkdirSafe(globalExtA);
    mkdirSafe(globalExtB);
    fs.writeFileSync(path.join(globalExtA, "alpha.ts"), "export default function () {}", "utf-8");
    fs.writeFileSync(path.join(globalExtB, "beta.ts"), "export default function () {}", "utf-8");

    const first = discoverPlayerOnePlugins({
      env: {
        ...buildDiscoveryEnv(stateDirA),
        PLAYER_ONE_PLUGIN_DISCOVERY_CACHE_MS: "5000",
      },
    });
    const second = discoverPlayerOnePlugins({
      env: {
        ...buildDiscoveryEnv(stateDirB),
        PLAYER_ONE_PLUGIN_DISCOVERY_CACHE_MS: "5000",
      },
    });

    expect(first.candidates.some((candidate) => candidate.idHint === "alpha")).toBe(true);
    expect(first.candidates.some((candidate) => candidate.idHint === "beta")).toBe(false);
    expect(second.candidates.some((candidate) => candidate.idHint === "alpha")).toBe(false);
    expect(second.candidates.some((candidate) => candidate.idHint === "beta")).toBe(true);
  });

  it("does not reuse extra-path discovery across env home changes", () => {
    const stateDir = makeTempDir();
    const homeA = makeTempDir();
    const homeB = makeTempDir();
    const pluginA = path.join(homeA, "plugins", "demo.ts");
    const pluginB = path.join(homeB, "plugins", "demo.ts");
    mkdirSafe(path.dirname(pluginA));
    mkdirSafe(path.dirname(pluginB));
    fs.writeFileSync(pluginA, "export default {}", "utf-8");
    fs.writeFileSync(pluginB, "export default {}", "utf-8");

    const first = discoverPlayerOnePlugins({
      extraPaths: ["~/plugins/demo.ts"],
      env: {
        ...buildDiscoveryEnv(stateDir),
        HOME: homeA,
        PLAYER_ONE_PLUGIN_DISCOVERY_CACHE_MS: "5000",
      },
    });
    const second = discoverPlayerOnePlugins({
      extraPaths: ["~/plugins/demo.ts"],
      env: {
        ...buildDiscoveryEnv(stateDir),
        HOME: homeB,
        PLAYER_ONE_PLUGIN_DISCOVERY_CACHE_MS: "5000",
      },
    });

    expect(first.candidates.find((candidate) => candidate.idHint === "demo")?.source).toBe(pluginA);
    expect(second.candidates.find((candidate) => candidate.idHint === "demo")?.source).toBe(pluginB);
  });

  it("treats configured load-path order as cache-significant", () => {
    const stateDir = makeTempDir();
    const pluginA = path.join(stateDir, "plugins", "alpha.ts");
    const pluginB = path.join(stateDir, "plugins", "beta.ts");
    mkdirSafe(path.dirname(pluginA));
    fs.writeFileSync(pluginA, "export default {}", "utf-8");
    fs.writeFileSync(pluginB, "export default {}", "utf-8");

    const env = {
      ...buildDiscoveryEnv(stateDir),
      PLAYER_ONE_PLUGIN_DISCOVERY_CACHE_MS: "5000",
    };

    const first = discoverPlayerOnePlugins({
      extraPaths: [pluginA, pluginB],
      env,
    });
    const second = discoverPlayerOnePlugins({
      extraPaths: [pluginB, pluginA],
      env,
    });

    expect(first.candidates.map((candidate) => candidate.idHint)).toEqual(["alpha", "beta"]);
    expect(second.candidates.map((candidate) => candidate.idHint)).toEqual(["beta", "alpha"]);
  });
});

// A bundled plugin root that is missing some of the known bundled plugins used
// to answer with a smaller plugin list and NO diagnostics, which is
// indistinguishable from a healthy root (the observed case: a dev checkout's
// dist-runtime/ holding 78 of 80, player-one-models and email absent, diagnostics
// empty). The first and fourth cases below are the pins -- both fail against
// the unfixed discovery walk. The second and third are controls: they pass with
// the fix reverted, and they are what stops the fix from shouting at every
// fixture root.
describe("bundled plugin root completeness diagnostics", () => {
  function materialiseBundledEntry(root: string, entry: GeneratedBundledPluginMetadata) {
    const dir = path.join(root, entry.dirName);
    mkdirSafe(dir);
    const built = path.resolve(dir, entry.source.built);
    mkdirSafe(path.dirname(built));
    fs.writeFileSync(built, "export default {}", "utf-8");
    return dir;
  }

  function discoverWithBundledRoot(bundledRoot: string, stateDir: string) {
    return discoverPlayerOnePlugins({
      cache: false,
      env: {
        PLAYER_ONE_STATE_DIR: stateDir,
        PLAYER_ONE_HOME: undefined,
        PLAYER_ONE_BUNDLED_PLUGINS_DIR: bundledRoot,
      },
    });
  }

  function missingDirDiagnostics(diagnostics: Array<{ message: string; pluginId?: string }>) {
    return diagnostics.filter((entry) =>
      entry.message.includes("bundled plugin directory missing from bundled plugin root"),
    );
  }

  it("names every required bundled plugin directory missing from a partially populated root, skipping optional add-ons", () => {
    const stateDir = makeTempDir();
    const bundledRoot = path.join(stateDir, "dist-runtime", "extensions");
    mkdirSafe(bundledRoot);
    const requiredEntries = BUNDLED_PLUGIN_METADATA.filter(
      (entry) => !isOptionalAddonId(entry.manifest.id) && !isOptionalAddonId(entry.dirName),
    );
    const [present, absent] = requiredEntries;
    expect(present).toBeDefined();
    expect(absent).toBeDefined();
    materialiseBundledEntry(bundledRoot, present);

    const result = discoverWithBundledRoot(bundledRoot, stateDir);

    // Positive control: the one plugin that IS staged is discovered, so the
    // fixture is a working bundled root rather than an inert directory.
    expect(result.candidates.map((candidate) => candidate.idHint)).toContain(present?.idHint);

    const missing = missingDirDiagnostics(result.diagnostics);
    expect(missing).toHaveLength(requiredEntries.length - 1);
    const forAbsent = missing.find((entry) => entry.message.includes(path.join(bundledRoot, absent?.dirName ?? "")));
    expect(forAbsent).toBeDefined();
    expect(forAbsent?.message).toContain(`root holds 1 of ${BUNDLED_PLUGIN_METADATA.length} known bundled plugins`);
    for (const addonId of OPTIONAL_ADDON_IDS) {
      expect(missing.some((entry) => entry.pluginId === addonId || entry.message.includes(addonId))).toBe(false);
    }
  });

  it("stays silent when only optional add-on directories are absent on a public install", () => {
    const stateDir = makeTempDir();
    const bundledRoot = path.join(stateDir, "dist", "extensions");
    mkdirSafe(bundledRoot);
    const requiredEntries = BUNDLED_PLUGIN_METADATA.filter(
      (entry) => !isOptionalAddonId(entry.manifest.id) && !isOptionalAddonId(entry.dirName),
    );
    for (const entry of requiredEntries) {
      materialiseBundledEntry(bundledRoot, entry);
    }

    const result = discoverWithBundledRoot(bundledRoot, stateDir);

    expect(result.candidates).toHaveLength(requiredEntries.length);
    expect(missingDirDiagnostics(result.diagnostics)).toEqual([]);
  });

  it("stays silent when the bundled root holds every known bundled plugin", () => {
    const stateDir = makeTempDir();
    const bundledRoot = path.join(stateDir, "dist", "extensions");
    mkdirSafe(bundledRoot);
    for (const entry of BUNDLED_PLUGIN_METADATA) {
      materialiseBundledEntry(bundledRoot, entry);
    }

    const result = discoverWithBundledRoot(bundledRoot, stateDir);

    expect(result.candidates).toHaveLength(BUNDLED_PLUGIN_METADATA.length);
    expect(missingDirDiagnostics(result.diagnostics)).toEqual([]);
  });

  it("stays silent for a root that holds none of the known bundled plugins", () => {
    const stateDir = makeTempDir();
    const bundledRoot = path.join(stateDir, "custom", "extensions");
    mkdirSafe(bundledRoot);
    fs.writeFileSync(path.join(bundledRoot, "solo.ts"), "export default {}", "utf-8");

    const result = discoverWithBundledRoot(bundledRoot, stateDir);

    expect(result.candidates.map((candidate) => candidate.idHint)).toEqual(["solo"]);
    expect(missingDirDiagnostics(result.diagnostics)).toEqual([]);
  });

  it("names a staged bundled directory whose entry file is absent", () => {
    const stateDir = makeTempDir();
    const bundledRoot = path.join(stateDir, "dist-runtime", "extensions");
    mkdirSafe(bundledRoot);
    const [present, hollow] = BUNDLED_PLUGIN_METADATA;
    materialiseBundledEntry(bundledRoot, present);
    const hollowDir = path.join(bundledRoot, hollow?.dirName ?? "");
    mkdirSafe(hollowDir);

    const result = discoverWithBundledRoot(bundledRoot, stateDir);

    const entryDiagnostic = result.diagnostics.find(
      (entry) => entry.message.includes("bundled plugin entry not found") && entry.message.includes(hollowDir),
    );
    expect(entryDiagnostic).toBeDefined();
    expect(entryDiagnostic?.level).toBe("warn");
    expect(result.candidates.map((candidate) => candidate.idHint)).not.toContain(hollow?.idHint);
  });
});
