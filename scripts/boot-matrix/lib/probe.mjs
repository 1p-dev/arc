/**
 * The naming probe, run INSIDE a container against the settled tree.
 *
 * Answers, from the SHIPPED resolver rather than from this harness's opinion:
 *   - what `resolveStateDir()` returns (the seam `player-one/plugin-sdk/state-paths`
 *     re-exports the canon resolver, so this is the runtime's own answer);
 *   - the lstat/readlink shape of every Easy and legacy spelling that matters;
 *   - the inode behind each spelling, so "same file through all spellings" is
 *     proven by the kernel and not by string equality;
 *   - the resolved config file's bytes.
 *
 * Usage:  node probe.mjs <homeDir>          -> JSON on stdout
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const home = process.argv[2] ?? process.env.HOME ?? "/home/node";

async function loadResolver() {
  // The dist path first (this is how a container resolves it); the bare
  // specifier is the fallback for a layout where /app is not the package root.
  for (const specifier of ["/app/dist/plugin-sdk/state-paths.js", "player-one/plugin-sdk/state-paths"]) {
    try {
      return { specifier, module: await import(specifier) };
    } catch {
      // try the next
    }
  }
  return null;
}

function inspect(target) {
  const row = { path: target };
  try {
    const stat = fs.lstatSync(target);
    row.kind = stat.isSymbolicLink() ? "symlink" : stat.isDirectory() ? "dir" : stat.isFile() ? "file" : "special";
    row.mode = (stat.mode & 0o7777).toString(8);
    if (stat.isSymbolicLink()) {
      row.linkTarget = fs.readlinkSync(target);
      row.linkTargetIsRelative = !path.isAbsolute(row.linkTarget);
    }
  } catch (error) {
    row.kind = "absent";
    row.error = String(error?.code ?? error);
    return row;
  }
  try {
    const real = fs.statSync(target);
    row.inode = String(real.ino);
    row.device = String(real.dev);
    row.realpath = fs.realpathSync(target);
  } catch (error) {
    row.resolveError = String(error?.code ?? error);
  }
  return row;
}

function digest(target) {
  try {
    return `sha256:${crypto.createHash("sha256").update(fs.readFileSync(target)).digest("hex")}`;
  } catch (error) {
    return `unreadable:${String(error?.code ?? error)}`;
  }
}

const resolver = await loadResolver();
const stateDir = resolver?.module?.resolveStateDir ? resolver.module.resolveStateDir() : null;

const spellings = [
  path.join(home, ".1p"),
  path.join(home, ".1p"),
  path.join(home, ".1p", "1p.json"),
  path.join(home, ".1p", "1p.json"),
  path.join(home, ".1p", "1p.json"),
  path.join(home, ".1p", "1p.json"),
];
if (stateDir) {
  spellings.push(stateDir, path.join(stateDir, "1p.json"), path.join(stateDir, "1p.json"));
}

const out = {
  home,
  resolverSpecifier: resolver?.specifier ?? null,
  resolvedStateDir: stateDir,
  env: {
    PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR ?? null,
    PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR ?? null,
    PLAYER_ONE_CONFIG_DIR: process.env.PLAYER_ONE_CONFIG_DIR ?? null,
    PLAYER_ONE_CONFIG_DIR: process.env.PLAYER_ONE_CONFIG_DIR ?? null,
    PLAYER_ONE_CONFIG_PATH: process.env.PLAYER_ONE_CONFIG_PATH ?? null,
    PLAYER_ONE_CONFIG_PATH: process.env.PLAYER_ONE_CONFIG_PATH ?? null,
    PLAYER_ONE_BUNDLED_PLUGIN_ROOT: process.env.PLAYER_ONE_BUNDLED_PLUGIN_ROOT ?? null,
  },
  entries: {},
  configBytes: {},
  configText: {},
};
for (const target of [...new Set(spellings)]) {
  out.entries[target] = inspect(target);
  if (target.endsWith(".json") && out.entries[target].kind !== "absent") {
    out.configBytes[target] = digest(target);
    try {
      out.configText[target] = fs.readFileSync(target, "utf-8");
    } catch (error) {
      out.configText[target] = `unreadable:${String(error?.code ?? error)}`;
    }
  }
}
process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
