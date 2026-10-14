import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

// A bundled extension's runtime dependencies are installed into
// dist/extensions/<id>/node_modules, because the bundle deliberately leaves
// them external (tsdown.config.ts `deps.neverBundle`) and the loader resolves
// them from that directory at runtime. Six extensions opt in
// (`player-one.bundle.stageRuntimeDependencies`), and this step was ~20 minutes
// of a ~25 minute bare-metal deploy on 2026-09-04.
//
// Almost all of it was `npm audit`. Measured on one extension (slack, 101
// packages, empty npm cache both times): the old flag set took 424s and the
// same install with `--no-audit --no-fund` took 6.6s. The audit call installs
// no bytes and nobody reads its output in a deploy, so it is off, and the
// installs that remain run four at a time. Nothing else changed: same flags,
// same ranges, same resolution, same trees.
//
// Deliberately NOT here:
//   - `--prefer-offline`: worth 1.8s per extension against a warm cache and it
//     resolves from possibly stale cached metadata, which would let a host that
//     builds often drift from a fresh image build. Not worth it against a step
//     that now costs seconds.
//   - a content cache of the resolved trees keyed by manifest hash: it cannot
//     live in dist (tsdown clears dist on every build), and outside dist it
//     makes a long-lived host ship a tree the image build would resolve
//     differently. npm's own cache is the reuse layer.
const NPM_INSTALL_ARGS = [
  "install",
  "--omit=dev",
  "--silent",
  "--ignore-scripts",
  "--legacy-peer-deps",
  "--package-lock=false",
  "--no-audit",
  "--no-fund",
];

const DEFAULT_CONCURRENCY = 4;
const MAX_CONCURRENCY = 8;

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

// The runtime under both of its names: `easy` (the package) and `openclaw` (its
// name before the rename, accepted for one release; the pair's owner is
// src/canon/env-names.ts, which this plain script cannot import). Every bundled
// extension links the runtime as a workspace dependency, and npm knows neither
// the `workspace:` protocol nor the peer range, so the link is stripped before
// the runtime install. The rename of 2026-08-29 turned this from "strip
// Player One" into "strip both": a name-keyed strip that missed made npm fail on
// `1p: workspace:*` in the image build.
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

// Exported for the flag pin in test/stage-bundled-plugin-runtime-deps.test.ts.
// Re-enabling the audit costs twenty minutes a deploy, and it costs it silently.
export function bundledRuntimeInstallArgs() {
  return [...NPM_INSTALL_ARGS];
}

// Width, in precedence order: an explicit width wins, then the host-wide
// PLAYER_ONE_SEQUENTIAL, then four.
//
// PLAYER_ONE_SEQUENTIAL is the deploy's existing "this host cannot take parallel
// build work" switch (host.example.com sets it; it has an OOM history), and build-on-host.sh
// tests it as NON-EMPTY (`[ -n "${PLAYER_ONE_SEQUENTIAL:-}" ]`). Match that exactly:
// deploy-remote.sh forwards it to the remote as `PLAYER_ONE_SEQUENTIAL='${PLAYER_ONE_SEQUENTIAL:-}'`,
// so on every deployed host the variable is PRESENT and usually empty. A plain
// `in process.env` check would read that as "on" and quietly make every deploy
// serial again.
function resolveConcurrency(params) {
  const explicit = params.concurrency ?? process.env.PLAYER_ONE_STAGE_DEPS_CONCURRENCY;
  const parsed = Number.parseInt(String(explicit ?? ""), 10);
  if (Number.isFinite(parsed) && parsed >= 1) {
    return Math.min(parsed, MAX_CONCURRENCY);
  }
  if ((process.env.PLAYER_ONE_SEQUENTIAL ?? "") !== "") {
    return 1;
  }
  return DEFAULT_CONCURRENCY;
}

async function runNpmInstall({ cwd }) {
  return await new Promise((resolve) => {
    const child = spawn("npm", NPM_INSTALL_ARGS, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      shell: process.platform === "win32",
    });
    let output = "";
    const collect = (chunk) => {
      output += chunk;
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    child.on("error", (error) => {
      resolve({ ok: false, output: `${output}\n${error?.message ?? error}`.trim() });
    });
    child.on("close", (code) => {
      resolve({ ok: code === 0, output: output.trim() });
    });
  });
}

async function installPluginRuntimeDeps(pluginDir, pluginId, runInstall) {
  sanitizeBundledManifestForRuntimeInstall(pluginDir);
  const result = await runInstall({ cwd: pluginDir, pluginId });
  if (result?.ok) {
    return;
  }
  throw new Error(`failed to stage bundled runtime deps for ${pluginId}: ${result?.output || "npm install failed"}`);
}

async function runWithConcurrency(items, limit, worker) {
  const results = Array.from({ length: items.length });
  let nextIndex = 0;
  const runners = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) {
        return;
      }
      results[index] = await worker(items[index]);
    }
  });
  await Promise.all(runners);
  return results;
}

export async function stageBundledPluginRuntimeDeps(params = {}) {
  const repoRoot = params.cwd ?? params.repoRoot ?? process.cwd();
  const runInstall = params.runInstall ?? runNpmInstall;
  const targets = [];

  for (const pluginDir of listBundledPluginRuntimeDirs(repoRoot)) {
    const packageJson = readJson(path.join(pluginDir, "package.json"));
    // Every extension's node_modules goes, staged or not: a tree left by an
    // earlier build must not ship beside a manifest that no longer declares it.
    removePathIfExists(path.join(pluginDir, "node_modules"));
    if (!hasRuntimeDeps(packageJson) || !shouldStageRuntimeDeps(packageJson)) {
      continue;
    }
    targets.push({ pluginDir, pluginId: path.basename(pluginDir) });
  }

  // Every target is attempted, so one broken manifest does not hide the next
  // one, and the first failure is then rethrown: a half-staged dist must never
  // reach the install step.
  const concurrency = resolveConcurrency(params);
  // One line the host log keeps: the width this run used (a sequential host reads 1).
  console.log(`stage-bundled-plugin-runtime-deps: ${targets.length} extension(s), concurrency ${concurrency}`);
  const outcomes = await runWithConcurrency(targets, concurrency, async (target) => {
    try {
      await installPluginRuntimeDeps(target.pluginDir, target.pluginId, runInstall);
      return undefined;
    } catch (error) {
      return error;
    }
  });
  const failure = outcomes.find(Boolean);
  if (failure) {
    throw failure;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  await stageBundledPluginRuntimeDeps();
}
