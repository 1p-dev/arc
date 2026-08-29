import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function writeJson(filePath, value) {
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function removePathIfExists(targetPath) {
  fs.rmSync(targetPath, { recursive: true, force: true });
}

function listBundledPluginRuntimeDirs(repoRoot) {
  const extensionsRoot = path.join(repoRoot, "dist", "extensions");
  if (!fs.existsSync(extensionsRoot)) {
    return [];
  }

  return fs
    .readdirSync(extensionsRoot, { withFileTypes: true })
    .filter((dirent) => dirent.isDirectory())
    .map((dirent) => path.join(extensionsRoot, dirent.name))
    .filter((pluginDir) => fs.existsSync(path.join(pluginDir, "package.json")));
}

function hasRuntimeDeps(packageJson) {
  return (
    Object.keys(packageJson.dependencies ?? {}).length > 0 ||
    Object.keys(packageJson.optionalDependencies ?? {}).length > 0
  );
}

function shouldStageRuntimeDeps(packageJson) {
  return packageJson.openclaw?.bundle?.stageRuntimeDependencies === true;
}

// The gateway under both of its names: `easy` (the package) and `openclaw` (its
// name before the rename, accepted for one release; the pair's owner is
// src/canon/env-names.ts, which this plain script cannot import). Every bundled
// extension links the gateway as a workspace dependency, and npm knows neither
// the `workspace:` protocol nor the peer range, so the link is stripped before
// the runtime install. The rename of 2026-08-29 turned this from "strip
// openclaw" into "strip both": a name-keyed strip that missed made npm fail on
// `easy: workspace:*` in the image build.
const GATEWAY_PACKAGE_NAMES = ["easy", "openclaw"];

function withoutGatewayPackage(section) {
  if (!section || !GATEWAY_PACKAGE_NAMES.some((name) => name in section)) {
    return { next: section, changed: false };
  }
  const next = { ...section };
  for (const name of GATEWAY_PACKAGE_NAMES) {
    delete next[name];
  }
  return { next: Object.keys(next).length === 0 ? undefined : next, changed: true };
}

export function sanitizeBundledManifestForRuntimeInstall(pluginDir) {
  const manifestPath = path.join(pluginDir, "package.json");
  const packageJson = readJson(manifestPath);
  let changed = false;

  for (const section of ["peerDependencies", "peerDependenciesMeta", "devDependencies"]) {
    const result = withoutGatewayPackage(packageJson[section]);
    if (!result.changed) {
      continue;
    }
    if (result.next === undefined) {
      delete packageJson[section];
    } else {
      packageJson[section] = result.next;
    }
    changed = true;
  }

  if (changed) {
    writeJson(manifestPath, packageJson);
  }
}

function installPluginRuntimeDeps(pluginDir, pluginId) {
  sanitizeBundledManifestForRuntimeInstall(pluginDir);
  const result = spawnSync(
    "npm",
    [
      "install",
      "--omit=dev",
      "--silent",
      "--ignore-scripts",
      "--legacy-peer-deps",
      "--package-lock=false",
    ],
    {
      cwd: pluginDir,
      encoding: "utf8",
      stdio: "pipe",
      shell: process.platform === "win32",
    },
  );
  if (result.status === 0) {
    return;
  }
  const output = [result.stderr, result.stdout].filter(Boolean).join("\n").trim();
  throw new Error(
    `failed to stage bundled runtime deps for ${pluginId}: ${output || "npm install failed"}`,
  );
}

export function stageBundledPluginRuntimeDeps(params = {}) {
  const repoRoot = params.cwd ?? params.repoRoot ?? process.cwd();
  for (const pluginDir of listBundledPluginRuntimeDirs(repoRoot)) {
    const pluginId = path.basename(pluginDir);
    const packageJson = readJson(path.join(pluginDir, "package.json"));
    const nodeModulesDir = path.join(pluginDir, "node_modules");
    removePathIfExists(nodeModulesDir);
    if (!hasRuntimeDeps(packageJson) || !shouldStageRuntimeDeps(packageJson)) {
      continue;
    }
    installPluginRuntimeDeps(pluginDir, pluginId);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  stageBundledPluginRuntimeDeps();
}
