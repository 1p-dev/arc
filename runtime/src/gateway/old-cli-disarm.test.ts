import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PLAYER_ONE_CLI_LAUNCHER } from "../canon/cli-launcher.js";
import { PLAYER_ONE_PACKAGE_NAME } from "../canon/package-name.js";
import {
  checkAndDisarmOldClisAtBoot,
  findActiveOldCliNames,
  getDisarmedOldCliNamesThisBoot,
  getLastOldCliDisarmReport,
  OLD_CLI_DISARM_STUB_MARKER,
  resetOldCliDisarmReportForTests,
} from "./old-cli-disarm.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFakePackage(params: {
  root: string;
  folderName: string;
  pkgName: string;
  version?: string;
  entryContent?: string;
}): { pkgDir: string; entryPath: string } {
  const pkgDir = path.join(params.root, params.folderName);
  const distDir = path.join(pkgDir, "dist");
  fs.mkdirSync(distDir, { recursive: true });
  fs.writeFileSync(
    path.join(pkgDir, "package.json"),
    JSON.stringify({ name: params.pkgName, version: params.version ?? "2026.1.24-3" }, null, 2),
    "utf8",
  );
  const entryPath = path.join(distDir, "entry.js");
  fs.writeFileSync(entryPath, params.entryContent ?? '#!/usr/bin/env node\nconsole.log("old-cli");\n', {
    mode: 0o755,
  });
  return { pkgDir, entryPath };
}

function createFakeLauncher(baseDir: string): string {
  const p1Root = path.join(baseDir, "player-one-pkg");
  fs.mkdirSync(p1Root, { recursive: true });
  fs.writeFileSync(path.join(p1Root, "package.json"), JSON.stringify({ name: PLAYER_ONE_PACKAGE_NAME }), "utf8");
  const launcher = path.join(p1Root, PLAYER_ONE_CLI_LAUNCHER);
  fs.writeFileSync(launcher, '#!/usr/bin/env node\nconsole.log("player-one");\n', { mode: 0o755 });
  return launcher;
}

afterEach(() => {
  resetOldCliDisarmReportForTests();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("old-cli-disarm boot check", () => {
  it("is completely read-only and touches nothing when no legacy home link resolves to the live state dir", () => {
    const root = makeTempDir("p1-disarm-none-");
    const homeDir = path.join(root, "home");
    const stateDir = path.join(homeDir, ".1p");
    const nodeModules = path.join(root, "node_modules");
    const binDir = path.join(root, "bin");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });

    const { entryPath } = writeFakePackage({
      root: nodeModules,
      folderName: "clawdbot",
      pkgName: "clawdbot",
    });
    const original = fs.readFileSync(entryPath, "utf8");
    const binPath = path.join(binDir, "clawdbot");
    fs.symlinkSync(entryPath, binPath);

    const warnings: string[] = [];
    const report = checkAndDisarmOldClisAtBoot({
      homeDir,
      stateDir,
      configHome: stateDir,
      nodeModulesRoots: [nodeModules],
      binDirs: [binDir],
      playerOneLauncherPath: createFakeLauncher(root),
      log: { warn: (m) => warnings.push(m) },
    });

    expect(report.activeNames).toEqual([]);
    expect(report.disarmed).toEqual([]);
    expect(report.unwritable).toEqual([]);
    expect(warnings).toEqual([]);
    expect(fs.readFileSync(entryPath, "utf8")).toBe(original);
    expect(fs.existsSync(`${entryPath}.disarmed`)).toBe(false);
    expect(fs.readlinkSync(binPath)).toBe(entryPath);
    expect(getDisarmedOldCliNamesThisBoot()).toEqual([]);
  });

  it("disarms user-owned old packages and bin links reversibly, preserves original bin symlink target, executes stub with exit 1, and is idempotent", () => {
    const root = makeTempDir("p1-disarm-ok-");
    const homeDir = path.join(root, "home");
    const stateDir = path.join(homeDir, ".1p");
    const nodeModules = path.join(homeDir, ".npm-global", "lib", "node_modules");
    const binDir = path.join(homeDir, ".npm-global", "bin");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });

    // Converted install links ~/.clawdbot and ~/.openclaw onto ~/.1p.
    fs.symlinkSync(".1p", path.join(homeDir, ".clawdbot"));
    fs.symlinkSync(".1p", path.join(homeDir, ".openclaw"));

    const launcher = createFakeLauncher(root);
    const oldContent = '#!/usr/bin/env node\nconsole.log("legacy-clawdbot");\n';
    const { entryPath: clawdbotEntry } = writeFakePackage({
      root: nodeModules,
      folderName: "clawdbot",
      pkgName: "clawdbot",
      version: "2026.1.24-3",
      entryContent: oldContent,
    });
    const { entryPath: openclawEntry } = writeFakePackage({
      root: nodeModules,
      folderName: "openclaw",
      pkgName: "openclaw",
      version: "2026.3.2",
    });

    const relativeTarget = "../lib/node_modules/clawdbot/dist/entry.js";
    const clawdbotBin = path.join(binDir, "clawdbot");
    fs.symlinkSync(relativeTarget, clawdbotBin);
    // openclaw bin already points at Player One launcher.
    const openclawBin = path.join(binDir, "openclaw");
    fs.symlinkSync(launcher, openclawBin);

    const warnings: string[] = [];
    const first = checkAndDisarmOldClisAtBoot({
      homeDir,
      stateDir,
      configHome: stateDir,
      nodeModulesRoots: [nodeModules],
      binDirs: [binDir],
      playerOneLauncherPath: launcher,
      log: { warn: (m) => warnings.push(m) },
    });

    expect(first.activeNames).toEqual(["clawdbot", "openclaw"]);
    expect(first.disarmed.map((d) => `${d.name}:${d.kind}`)).toEqual([
      "clawdbot:package",
      "openclaw:package",
      "clawdbot:bin",
    ]);
    expect(first.alreadyDisarmed.map((d) => `${d.name}:${d.kind}`)).toEqual(["openclaw:bin"]);
    expect(first.unwritable).toEqual([]);
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain("evt=old_cli_disarmed");
    expect(getDisarmedOldCliNamesThisBoot()).toEqual(["clawdbot", "openclaw"]);
    expect(getLastOldCliDisarmReport()).toEqual(first);

    // Original entry preserved as entry.js.disarmed (does not match */dist/entry.js).
    expect(fs.readFileSync(`${clawdbotEntry}.disarmed`, "utf8")).toBe(oldContent);
    expect(fs.readFileSync(clawdbotEntry, "utf8")).toContain(OLD_CLI_DISARM_STUB_MARKER);
    expect(fs.existsSync(`${openclawEntry}.disarmed`)).toBe(true);

    // Bin repointed to 1p.mjs launcher AND original symlink target preserved at <bin>.disarmed for undo.
    expect(fs.realpathSync(clawdbotBin)).toBe(fs.realpathSync(launcher));
    expect(fs.readlinkSync(`${clawdbotBin}.disarmed`)).toBe(relativeTarget);
    expect(fs.realpathSync(openclawBin)).toBe(fs.realpathSync(launcher));

    // Executing the disarmed entry prints the expected message and exits 1.
    let stderr = "";
    let status: number | undefined;
    try {
      execFileSync(process.execPath, [clawdbotEntry], { stdio: "pipe", encoding: "utf8" });
    } catch (err) {
      const execErr = err as { status?: number; stderr?: string };
      status = execErr.status;
      stderr = String(execErr.stderr ?? "");
    }
    expect(status).toBe(1);
    expect(stderr).toContain("This is an older program; Player One replaced it. Use `1p`.");

    // Second boot is idempotent: zero new disarms, original .disarmed files untouched.
    const warnings2: string[] = [];
    const second = checkAndDisarmOldClisAtBoot({
      homeDir,
      stateDir,
      configHome: stateDir,
      nodeModulesRoots: [nodeModules],
      binDirs: [binDir],
      playerOneLauncherPath: launcher,
      log: { warn: (m) => warnings2.push(m) },
    });
    expect(second.disarmed).toEqual([]);
    expect(second.alreadyDisarmed.length).toBe(4);
    expect(warnings2).toEqual([]);
    expect(fs.readFileSync(`${clawdbotEntry}.disarmed`, "utf8")).toBe(oldContent);
    expect(fs.readlinkSync(`${clawdbotBin}.disarmed`)).toBe(relativeTarget);
    expect(getDisarmedOldCliNamesThisBoot()).toEqual([]);

    // Undoing restores the exact original symlink target.
    fs.renameSync(`${clawdbotBin}.disarmed`, clawdbotBin);
    expect(fs.readlinkSync(clawdbotBin)).toBe(relativeTarget);
  });

  it("never touches a package whose package.json name is player-one", () => {
    const root = makeTempDir("p1-disarm-self-");
    const homeDir = path.join(root, "home");
    const stateDir = path.join(homeDir, ".1p");
    const nodeModules = path.join(root, "node_modules");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.symlinkSync(".1p", path.join(homeDir, ".openclaw"));

    const original = '#!/usr/bin/env node\nconsole.log("real-player-one");\n';
    const { entryPath } = writeFakePackage({
      root: nodeModules,
      folderName: "openclaw",
      pkgName: PLAYER_ONE_PACKAGE_NAME,
      entryContent: original,
    });

    const report = checkAndDisarmOldClisAtBoot({
      homeDir,
      stateDir,
      configHome: stateDir,
      nodeModulesRoots: [nodeModules],
      binDirs: [],
      playerOneLauncherPath: createFakeLauncher(root),
    });

    expect(report.disarmed).toEqual([]);
    expect(report.unwritable).toEqual([]);
    expect(fs.readFileSync(entryPath, "utf8")).toBe(original);
    expect(fs.existsSync(`${entryPath}.disarmed`)).toBe(false);
  });

  it("refuses symlinks that escape the node_modules root or dist/entry.js symlinks", () => {
    const root = makeTempDir("p1-disarm-escape-");
    const homeDir = path.join(root, "home");
    const stateDir = path.join(homeDir, ".1p");
    const nodeModules = path.join(root, "node_modules");
    const outsideDir = path.join(root, "outside");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(nodeModules, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    fs.symlinkSync(".1p", path.join(homeDir, ".clawdbot"));
    fs.symlinkSync(".1p", path.join(homeDir, ".moltbot"));

    // Case 1: package directory itself is a symlink escaping node_modules.
    const { pkgDir: escapedPkg, entryPath: escapedEntry } = writeFakePackage({
      root: outsideDir,
      folderName: "clawdbot",
      pkgName: "clawdbot",
    });
    fs.symlinkSync(escapedPkg, path.join(nodeModules, "clawdbot"));

    // Case 2: dist/entry.js inside package is a symlink to an outside file.
    const outsideFile = path.join(outsideDir, "victim.js");
    fs.writeFileSync(outsideFile, "do-not-touch\n", "utf8");
    const moltbotDist = path.join(nodeModules, "moltbot", "dist");
    fs.mkdirSync(moltbotDist, { recursive: true });
    fs.writeFileSync(
      path.join(nodeModules, "moltbot", "package.json"),
      JSON.stringify({ name: "moltbot", version: "1.0.0" }),
      "utf8",
    );
    fs.symlinkSync(outsideFile, path.join(moltbotDist, "entry.js"));

    const report = checkAndDisarmOldClisAtBoot({
      homeDir,
      stateDir,
      configHome: stateDir,
      nodeModulesRoots: [nodeModules],
      binDirs: [],
      playerOneLauncherPath: createFakeLauncher(root),
    });

    expect(report.disarmed).toEqual([]);
    expect(report.unwritable).toEqual([
      expect.objectContaining({ name: "clawdbot", kind: "package", reason: "outside_root" }),
      expect.objectContaining({ name: "moltbot", kind: "package", reason: "outside_root" }),
    ]);
    expect(fs.readFileSync(escapedEntry, "utf8")).not.toContain(OLD_CLI_DISARM_STUB_MARKER);
    expect(fs.readFileSync(outsideFile, "utf8")).toBe("do-not-touch\n");
  });

  it("reports files not owned by the running user without modifying them", () => {
    const root = makeTempDir("p1-disarm-uid-");
    const homeDir = path.join(root, "home");
    const stateDir = path.join(homeDir, ".1p");
    const nodeModules = path.join(homeDir, ".npm-global", "lib", "node_modules");
    const binDir = path.join(homeDir, ".npm-global", "bin");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    fs.symlinkSync(".1p", path.join(homeDir, ".clawdbot"));

    const original = '#!/usr/bin/env node\nconsole.log("system-clawdbot");\n';
    const { entryPath } = writeFakePackage({
      root: nodeModules,
      folderName: "clawdbot",
      pkgName: "clawdbot",
      version: "2026.1.24-3",
      entryContent: original,
    });
    const binPath = path.join(binDir, "clawdbot");
    fs.symlinkSync(entryPath, binPath);

    // Simulate a different running uid (e.g. files owned by another user / root).
    const currentUid = typeof process.getuid === "function" ? process.getuid() : 1000;
    const simulatedDifferentUid = currentUid + 1;

    const warnings: string[] = [];
    const report = checkAndDisarmOldClisAtBoot({
      homeDir,
      stateDir,
      configHome: stateDir,
      nodeModulesRoots: [nodeModules],
      binDirs: [binDir],
      playerOneLauncherPath: createFakeLauncher(root),
      uid: simulatedDifferentUid,
      log: { warn: (m) => warnings.push(m) },
    });

    expect(report.disarmed).toEqual([]);
    expect(report.unwritable).toEqual([
      expect.objectContaining({ name: "clawdbot", kind: "package", reason: "not_owned_by_user" }),
      expect.objectContaining({ name: "clawdbot", kind: "bin", reason: "not_owned_by_user" }),
    ]);
    expect(warnings.some((line) => line.includes("evt=old_cli_disarm_skipped"))).toBe(true);
    expect(fs.readFileSync(entryPath, "utf8")).toBe(original);
    expect(fs.existsSync(`${entryPath}.disarmed`)).toBe(false);
    expect(fs.readlinkSync(binPath)).toBe(entryPath);
  });

  it("never disarms anything when running as root (uid 0) and leaves system/outside-prefix copies untouched with a log line", () => {
    const root = makeTempDir("p1-disarm-ownership-ruling-");
    const homeDir = path.join(root, "home");
    const stateDir = path.join(homeDir, ".1p");
    const userPrefix = path.join(root, "user-npm-prefix");
    const userPrefixModules = path.join(userPrefix, "lib", "node_modules");
    const outsideModules = path.join(root, "system-lib", "node_modules");
    const outsideBinDir = path.join(root, "system-bin");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(outsideBinDir, { recursive: true });
    fs.symlinkSync(".1p", path.join(homeDir, ".clawdbot"));
    fs.symlinkSync(".1p", path.join(homeDir, ".openclaw"));

    const launcher = createFakeLauncher(root);
    const { entryPath: prefixEntry } = writeFakePackage({
      root: userPrefixModules,
      folderName: "clawdbot",
      pkgName: "clawdbot",
    });
    const { entryPath: outsideEntry } = writeFakePackage({
      root: outsideModules,
      folderName: "openclaw",
      pkgName: "openclaw",
    });
    const outsideBin = path.join(outsideBinDir, "openclaw");
    fs.symlinkSync(outsideEntry, outsideBin);

    // 1. Running as root (uid 0) disarms NOTHING even under userPrefix.
    const rootWarnings: string[] = [];
    const rootReport = checkAndDisarmOldClisAtBoot({
      platform: "linux",
      uid: 0,
      env: { NPM_CONFIG_PREFIX: userPrefix },
      homeDir,
      stateDir,
      configHome: stateDir,
      nodeModulesRoots: [userPrefixModules, outsideModules],
      binDirs: [outsideBinDir],
      playerOneLauncherPath: launcher,
      log: { warn: (m) => rootWarnings.push(m) },
    });
    expect(rootReport.disarmed).toEqual([]);
    expect(rootReport.unwritable.every((entry) => entry.reason === "running_as_root")).toBe(true);
    expect(rootReport.unwritable).toHaveLength(3);
    expect(rootWarnings.some((line) => line.includes("evt=old_cli_disarm_skipped"))).toBe(true);
    expect(fs.existsSync(`${prefixEntry}.disarmed`)).toBe(false);

    // 2. Non-root user disarms copy under user-owned NPM_CONFIG_PREFIX, leaves outside-prefix copy alone with log line.
    const userWarnings: string[] = [];
    const userReport = checkAndDisarmOldClisAtBoot({
      platform: "linux",
      env: { NPM_CONFIG_PREFIX: userPrefix },
      homeDir,
      stateDir,
      configHome: stateDir,
      nodeModulesRoots: [userPrefixModules, outsideModules],
      binDirs: [outsideBinDir],
      playerOneLauncherPath: launcher,
      log: { warn: (m) => userWarnings.push(m) },
    });
    expect(userReport.disarmed.map((d) => `${d.name}:${d.kind}`)).toEqual(["clawdbot:package"]);
    expect(userReport.unwritable).toEqual([
      expect.objectContaining({ name: "openclaw", kind: "package", reason: "outside_user_prefix" }),
      expect.objectContaining({ name: "openclaw", kind: "bin", reason: "outside_user_prefix" }),
    ]);
    expect(userWarnings.some((line) => line.includes("evt=old_cli_disarm_skipped"))).toBe(true);
    expect(fs.existsSync(`${prefixEntry}.disarmed`)).toBe(true);
    expect(fs.existsSync(`${outsideEntry}.disarmed`)).toBe(false);
    expect(fs.readlinkSync(outsideBin)).toBe(outsideEntry);
  });

  it("on Windows, disarms only copies under the user profile (%APPDATA%/%LOCALAPPDATA%) and leaves system copies alone with a log line", () => {
    const root = makeTempDir("p1-disarm-win-");
    const homeDir = path.join(root, "Users", "alice");
    const stateDir = path.join(homeDir, ".1p");
    const appData = path.join(homeDir, "AppData", "Roaming");
    const localAppData = path.join(homeDir, "AppData", "Local");
    const appDataModules = path.join(appData, "npm", "node_modules");
    const programFilesModules = path.join(root, "ProgramFiles", "nodejs", "node_modules");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(localAppData, { recursive: true });
    fs.symlinkSync(".1p", path.join(homeDir, ".clawdbot"));
    fs.symlinkSync(".1p", path.join(homeDir, ".openclaw"));

    const { entryPath: userEntry } = writeFakePackage({
      root: appDataModules,
      folderName: "clawdbot",
      pkgName: "clawdbot",
    });
    const { entryPath: sysEntry } = writeFakePackage({
      root: programFilesModules,
      folderName: "openclaw",
      pkgName: "openclaw",
    });

    const warnings: string[] = [];
    const report = checkAndDisarmOldClisAtBoot({
      platform: "win32",
      uid: null,
      env: { USERPROFILE: homeDir, APPDATA: appData, LOCALAPPDATA: localAppData },
      homeDir,
      stateDir,
      configHome: stateDir,
      nodeModulesRoots: [appDataModules, programFilesModules],
      binDirs: [],
      playerOneLauncherPath: createFakeLauncher(root),
      log: { warn: (m) => warnings.push(m) },
    });

    expect(report.disarmed.map((d) => `${d.name}:${d.kind}`)).toEqual(["clawdbot:package"]);
    expect(report.unwritable).toEqual([
      expect.objectContaining({ name: "openclaw", kind: "package", reason: "outside_user_prefix" }),
    ]);
    expect(warnings.some((line) => line.includes("evt=old_cli_disarm_skipped"))).toBe(true);
    expect(fs.existsSync(`${userEntry}.disarmed`)).toBe(true);
    expect(fs.existsSync(`${sysEntry}.disarmed`)).toBe(false);
  });

  it("ignores unrelated binaries on PATH that happen to share an old CLI name", () => {
    const root = makeTempDir("p1-disarm-unrelated-");
    const homeDir = path.join(root, "home");
    const stateDir = path.join(homeDir, ".1p");
    const binDir = path.join(root, "bin");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    fs.symlinkSync(".1p", path.join(homeDir, ".clawdbot"));

    const unrelated = path.join(binDir, "clawdbot");
    fs.writeFileSync(unrelated, "#!/bin/sh\necho custom-script\n", { mode: 0o755 });

    const report = checkAndDisarmOldClisAtBoot({
      homeDir,
      stateDir,
      configHome: stateDir,
      nodeModulesRoots: [],
      binDirs: [binDir],
      playerOneLauncherPath: createFakeLauncher(root),
    });

    expect(report.disarmed).toEqual([]);
    expect(fs.readFileSync(unrelated, "utf8")).toBe("#!/bin/sh\necho custom-script\n");
  });

  it("matches when ~/.clawdbot points to configHome even if stateDir is split", () => {
    const root = makeTempDir("p1-disarm-split-");
    const homeDir = path.join(root, "home");
    const configHome = path.join(homeDir, ".1p");
    const stateDir = path.join(root, "data-state");
    fs.mkdirSync(configHome, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    fs.symlinkSync(".1p", path.join(homeDir, ".clawdbot"));

    expect(findActiveOldCliNames({ homeDir, stateDir, configHome })).toEqual(["clawdbot"]);
  });
});
