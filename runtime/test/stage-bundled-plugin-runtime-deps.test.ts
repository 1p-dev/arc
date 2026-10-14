import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  bundledRuntimeInstallArgs,
  sanitizeBundledManifestForRuntimeInstall,
  stageBundledPluginRuntimeDeps,
} from "../scripts/stage-bundled-plugin-runtime-deps.mjs";

/**
 * Before `npm install` stages a bundled extension's runtime dependencies into
 * dist/extensions/<id>/node_modules, the extension's link to the runtime has to
 * go: npm understands neither `workspace:*` nor the peer range, and the runtime
 * is resolved at runtime through the image's node_modules links, never
 * installed. The gateway is `easy` since the rename (R1 step 4) and was
 * `openclaw` before; the strip must recognise both, because the first image
 * build after the rename failed exactly here.
 */

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function manifestDir(manifest: Record<string, unknown>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-stage-runtime-deps-"));
  tempDirs.push(dir);
  fs.writeFileSync(path.join(dir, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return dir;
}

function readManifest(dir: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as Record<string, unknown>;
}

describe("sanitizeBundledManifestForRuntimeInstall", () => {
  for (const name of ["easy", "openclaw"]) {
    it(`strips the gateway link named ${name} from every section and keeps the rest`, () => {
      const dir = manifestDir({
        name: "@player-one/discord",
        dependencies: { "discord-api-types": "^0.38.0" },
        devDependencies: { [name]: "workspace:*", vitest: "^3.0.0" },
        peerDependencies: { [name]: ">=2026.3.22", zod: "^4.0.0" },
        peerDependenciesMeta: { [name]: { optional: true } },
      });

      sanitizeBundledManifestForRuntimeInstall(dir);

      expect(readManifest(dir)).toEqual({
        name: "@player-one/discord",
        dependencies: { "discord-api-types": "^0.38.0" },
        devDependencies: { vitest: "^3.0.0" },
        peerDependencies: { zod: "^4.0.0" },
      });
    });
  }

  it("strips both names when a manifest carries both", () => {
    const dir = manifestDir({
      name: "@player-one/matrix",
      dependencies: { "matrix-js-sdk": "^1.0.0" },
      devDependencies: { easy: "workspace:*", openclaw: "workspace:*" },
      peerDependencies: { easy: ">=2026.3.22", openclaw: ">=2026.3.22" },
      peerDependenciesMeta: { easy: { optional: true }, openclaw: { optional: true } },
    });

    sanitizeBundledManifestForRuntimeInstall(dir);

    expect(readManifest(dir)).toEqual({
      name: "@player-one/matrix",
      dependencies: { "matrix-js-sdk": "^1.0.0" },
    });
  });

  it("leaves a manifest without the gateway link byte-identical", () => {
    const dir = manifestDir({
      name: "@player-one/acpx",
      dependencies: { "@agentclientprotocol/sdk": "^0.20.0" },
      devDependencies: { vitest: "^3.0.0" },
    });
    const manifestPath = path.join(dir, "package.json");
    const before = fs.readFileSync(manifestPath, "utf8");
    const mtimeBefore = fs.statSync(manifestPath).mtimeMs;

    sanitizeBundledManifestForRuntimeInstall(dir);

    expect(fs.readFileSync(manifestPath, "utf8")).toBe(before);
    expect(fs.statSync(manifestPath).mtimeMs).toBe(mtimeBefore);
  });
});

/**
 * The staging step itself, which was ~20 minutes of a ~25 minute bare-metal
 * deploy on 2026-09-04 and is now seconds. Measured on one extension (slack,
 * 101 packages, empty npm cache both times): the old flag set 424s, the same
 * install with `--no-audit --no-fund` 6.6s. So the flag list is pinned, and so
 * is the concurrency that installs what is left.
 */

type FakeInstall = {
  runInstall: (params: { cwd: string; pluginId: string }) => Promise<{ ok: boolean; output: string }>;
  calls: string[];
  peakConcurrency: number;
  manifests: Record<string, Record<string, unknown>>;
};

function repoRootDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-stage-runtime-deps-repo-"));
  tempDirs.push(dir);
  return dir;
}

function writeDistExtension(repoRoot: string, id: string, manifest: Record<string, unknown>): string {
  const pluginDir = path.join(repoRoot, "dist", "extensions", id);
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.writeFileSync(path.join(pluginDir, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return pluginDir;
}

function stagedManifest(id: string, dependencies: Record<string, string>): Record<string, unknown> {
  return {
    name: `@player-one/${id}`,
    version: "2026.3.22",
    dependencies,
    devDependencies: { easy: "workspace:*" },
    openclaw: { bundle: { stageRuntimeDependencies: true } },
  };
}

function fakeInstall(options: { fail?: string; delayMs?: number } = {}): FakeInstall {
  const state: FakeInstall = {
    calls: [],
    peakConcurrency: 0,
    manifests: {},
    runInstall: async () => ({ ok: true, output: "" }),
  };
  let active = 0;
  state.runInstall = async ({ cwd, pluginId }) => {
    active += 1;
    state.peakConcurrency = Math.max(state.peakConcurrency, active);
    state.calls.push(pluginId);
    state.manifests[pluginId] = JSON.parse(fs.readFileSync(path.join(cwd, "package.json"), "utf8"));
    try {
      if (options.delayMs) {
        await new Promise((resolve) => setTimeout(resolve, options.delayMs));
      }
      if (options.fail === pluginId) {
        return { ok: false, output: `npm ERR! could not resolve ${pluginId}` };
      }
      fs.mkdirSync(path.join(cwd, "node_modules", "left-pad"), { recursive: true });
      return { ok: true, output: "" };
    } finally {
      active -= 1;
    }
  };
  return state;
}

describe("bundledRuntimeInstallArgs", () => {
  it("keeps the audit and funding calls off", () => {
    // Two registry round-trips that install nothing and that nobody reads in a
    // deploy. Re-enabling either costs about twenty minutes a deploy, silently.
    expect(bundledRuntimeInstallArgs()).toContain("--no-audit");
    expect(bundledRuntimeInstallArgs()).toContain("--no-fund");
  });

  it("still installs production dependencies the way it always did", () => {
    // Resolution must not move: same ranges, same flags, same trees as the
    // serial version shipped.
    expect(bundledRuntimeInstallArgs()).toEqual([
      "install",
      "--omit=dev",
      "--silent",
      "--ignore-scripts",
      "--legacy-peer-deps",
      "--package-lock=false",
      "--no-audit",
      "--no-fund",
    ]);
  });
});

describe("stageBundledPluginRuntimeDeps", () => {
  it("installs an opted-in extension from its sanitised manifest", async () => {
    const repoRoot = repoRootDir();
    writeDistExtension(repoRoot, "telegram", stagedManifest("telegram", { grammy: "^1.0.0" }));
    const runner = fakeInstall();

    await stageBundledPluginRuntimeDeps({ cwd: repoRoot, runInstall: runner.runInstall });

    expect(runner.calls).toEqual(["telegram"]);
    // The gateway link is stripped before npm sees the manifest, never after.
    expect(runner.manifests.telegram).not.toHaveProperty("devDependencies");
    expect(fs.existsSync(path.join(repoRoot, "dist", "extensions", "telegram", "node_modules"))).toBe(true);
  });

  it("stages only opted-in extensions and clears a stale tree from the rest", async () => {
    const repoRoot = repoRootDir();
    const optedOut = writeDistExtension(repoRoot, "matrix", {
      name: "@player-one/matrix",
      dependencies: { "matrix-js-sdk": "^1.0.0" },
    });
    const noDeps = writeDistExtension(repoRoot, "diffs", {
      name: "@player-one/diffs",
      openclaw: { bundle: { stageRuntimeDependencies: true } },
    });
    writeDistExtension(repoRoot, "acpx", stagedManifest("acpx", { acpx: "^1.0.0" }));
    fs.mkdirSync(path.join(optedOut, "node_modules", "stale"), { recursive: true });
    fs.mkdirSync(path.join(noDeps, "node_modules", "stale"), { recursive: true });
    const runner = fakeInstall();

    await stageBundledPluginRuntimeDeps({ cwd: repoRoot, runInstall: runner.runInstall });

    expect(runner.calls).toEqual(["acpx"]);
    expect(fs.existsSync(path.join(optedOut, "node_modules"))).toBe(false);
    expect(fs.existsSync(path.join(noDeps, "node_modules"))).toBe(false);
  });

  it("installs several extensions at once, bounded by the concurrency limit", async () => {
    const repoRoot = repoRootDir();
    for (const id of ["acpx", "discord", "email", "feishu", "slack", "telegram"]) {
      writeDistExtension(repoRoot, id, stagedManifest(id, { [`${id}-dep`]: "^1.0.0" }));
    }
    const runner = fakeInstall({ delayMs: 20 });

    await stageBundledPluginRuntimeDeps({ cwd: repoRoot, runInstall: runner.runInstall, concurrency: 4 });

    expect(runner.calls.length).toBe(6);
    expect(runner.peakConcurrency).toBeGreaterThan(1);
    expect(runner.peakConcurrency).toBeLessThanOrEqual(4);
  });

  it("installs in parallel by DEFAULT, with no width passed", async () => {
    // The pin above passes `concurrency: 4`, so it says nothing about the
    // shipped default. This one is what stops the default going back to serial.
    vi.stubEnv("PLAYER_ONE_STAGE_DEPS_CONCURRENCY", "");
    vi.stubEnv("PLAYER_ONE_SEQUENTIAL", "");
    const repoRoot = repoRootDir();
    for (const id of ["acpx", "discord", "email", "feishu", "slack", "telegram"]) {
      writeDistExtension(repoRoot, id, stagedManifest(id, { [`${id}-dep`]: "^1.0.0" }));
    }
    const runner = fakeInstall({ delayMs: 20 });

    await stageBundledPluginRuntimeDeps({ cwd: repoRoot, runInstall: runner.runInstall });

    expect(runner.calls.length).toBe(6);
    expect(runner.peakConcurrency).toBeGreaterThan(1);
  });

  it("runs one at a time when the width is set to one", async () => {
    const repoRoot = repoRootDir();
    for (const id of ["slack", "telegram"]) {
      writeDistExtension(repoRoot, id, stagedManifest(id, { [`${id}-dep`]: "^1.0.0" }));
    }
    const runner = fakeInstall({ delayMs: 10 });

    await stageBundledPluginRuntimeDeps({ cwd: repoRoot, runInstall: runner.runInstall, concurrency: 1 });

    expect(runner.peakConcurrency).toBe(1);
  });

  it("installs one at a time when the host says PLAYER_ONE_SEQUENTIAL", async () => {
    // The deploy's existing "this host cannot take parallel build work" switch.
    // host.example.com sets it (OOM history) and deploy-remote.sh forwards it to the remote.
    vi.stubEnv("PLAYER_ONE_STAGE_DEPS_CONCURRENCY", "");
    vi.stubEnv("PLAYER_ONE_SEQUENTIAL", "1");
    const repoRoot = repoRootDir();
    for (const id of ["acpx", "discord", "email", "feishu", "slack", "telegram"]) {
      writeDistExtension(repoRoot, id, stagedManifest(id, { [`${id}-dep`]: "^1.0.0" }));
    }
    const runner = fakeInstall({ delayMs: 10 });

    await stageBundledPluginRuntimeDeps({ cwd: repoRoot, runInstall: runner.runInstall });

    expect(runner.calls.length).toBe(6);
    expect(runner.peakConcurrency).toBe(1);
  });

  it("lets an explicit width beat an inherited PLAYER_ONE_SEQUENTIAL", async () => {
    vi.stubEnv("PLAYER_ONE_SEQUENTIAL", "1");
    vi.stubEnv("PLAYER_ONE_STAGE_DEPS_CONCURRENCY", "4");
    const repoRoot = repoRootDir();
    for (const id of ["acpx", "discord", "email", "feishu", "slack", "telegram"]) {
      writeDistExtension(repoRoot, id, stagedManifest(id, { [`${id}-dep`]: "^1.0.0" }));
    }
    const runner = fakeInstall({ delayMs: 20 });

    await stageBundledPluginRuntimeDeps({ cwd: repoRoot, runInstall: runner.runInstall });

    expect(runner.peakConcurrency).toBeGreaterThan(1);
    expect(runner.peakConcurrency).toBeLessThanOrEqual(4);
  });

  it("reads an EMPTY PLAYER_ONE_SEQUENTIAL as off, which is the shape the deploy forwards", async () => {
    // deploy-remote.sh sends `PLAYER_ONE_SEQUENTIAL='${PLAYER_ONE_SEQUENTIAL:-}'`, so the
    // variable is present and empty on every host that has not asked for
    // serial. Reading presence rather than a non-empty value would make every
    // deploy serial and quietly undo this change.
    vi.stubEnv("PLAYER_ONE_STAGE_DEPS_CONCURRENCY", "");
    vi.stubEnv("PLAYER_ONE_SEQUENTIAL", "");
    const repoRoot = repoRootDir();
    for (const id of ["acpx", "discord", "email", "feishu", "slack", "telegram"]) {
      writeDistExtension(repoRoot, id, stagedManifest(id, { [`${id}-dep`]: "^1.0.0" }));
    }
    const runner = fakeInstall({ delayMs: 20 });

    await stageBundledPluginRuntimeDeps({ cwd: repoRoot, runInstall: runner.runInstall });

    expect(runner.peakConcurrency).toBeGreaterThan(1);
  });

  it("keeps a failed install fatal, names the extension, and still runs its siblings", async () => {
    const repoRoot = repoRootDir();
    writeDistExtension(repoRoot, "discord", stagedManifest("discord", { "discord-api-types": "^0.38.0" }));
    writeDistExtension(repoRoot, "slack", stagedManifest("slack", { "@slack/bolt": "^4.0.0" }));
    const runner = fakeInstall({ fail: "discord" });

    await expect(stageBundledPluginRuntimeDeps({ cwd: repoRoot, runInstall: runner.runInstall })).rejects.toThrow(
      /failed to stage bundled runtime deps for discord: npm ERR! could not resolve discord/,
    );

    expect(runner.calls.toSorted()).toEqual(["discord", "slack"]);
  });

  it("does nothing when there is no dist to stage", async () => {
    const repoRoot = repoRootDir();
    const runner = fakeInstall();

    await stageBundledPluginRuntimeDeps({ cwd: repoRoot, runInstall: runner.runInstall });

    expect(runner.calls).toEqual([]);
  });
});
