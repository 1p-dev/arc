#!/usr/bin/env node
/**
 * docker-setup.mjs -- Pre-flight setup for the Easy container.
 *
 * Runs BEFORE the runtime starts (called from ops/deploy/start.sh).
 * Handles config seeding/migration, auth centralisation, workspace
 * template seeding, and config sanitisation -- everything that used
 * to be inline shell + node -e hacks in start.sh.
 *
 * Expects to run as the `node` user (chown is handled by start.sh
 * before this script is invoked).
 *
 * STATE DIR vs CONFIG FILE (read this before touching paths):
 *   - The "state dir" is EASY_STATE_DIR (=/data/state in the image). It is
 *     the root for runtime-owned runtime state: the config file, devices/,
 *     agents/, state credentials, canvas/, cron/, identity/, sessions, etc.
 *     Workspaces, installed skills, canonical auth and legacy user-prompt
 *     credentials have intentional HOME/platform-resolved locations.
 *   - The config file lives INSIDE the state dir, and WHICH NAME it carries is
 *     the canon's fact, not this script's: resolveContainerConfigFile() below
 *     asks runtime/src/canon/config-path.ts through the
 *     `easy/plugin-sdk/state-paths` seam. NEVER hardcode a config filename
 *     here -- this script runs BEFORE the gateway, so the name it seeds is the
 *     name the resolver then finds and agrees with for the life of the install.
 *   This script used to write the config under $HOME/.openclaw while the runtime
 *   read it from $EASY_STATE_DIR -- two divergent files. CONFIG_FILE below now
 *   mirrors the runtime's resolution; mergeStateTreesOnce() reconciles the
 *   legacy home path with the authoritative state copy once. NEVER hardcode
 *   $HOME/.openclaw/openclaw.json.
 */

import * as fs from "fs";
import * as path from "path";
import { pathToFileURL } from "url";
import { pinBundledPlugins } from "./pin-bundled-plugins.mjs";
import {
  centraliseAuthProfileFile,
  copyFileAtomicMissingOnly,
  migrateDirectoryToSymlink,
  normaliseCanonicalAuthProfileStore,
  reconcileCanonicalAuthProfileStore,
  replacePathWithSymlink,
  runOneTimeFilesystemRecovery,
  writeJsonFileAtomic,
} from "easy/plugin-sdk/easy-filesystem-migrations";
import { EASY_CONFIG_FILENAME, resolveConfigFilenameIn } from "easy/plugin-sdk/state-paths";

const HOME = process.env.HOME || "/home/node";
const CONFIG_DIR = path.join(HOME, ".openclaw");
const STATE_DIR = process.env.EASY_STATE_DIR || "/data/state";

/**
 * WHICH CONFIG FILE THIS INSTALL USES.
 *
 * The rule belongs to the canon (runtime/src/canon/config-path.ts) and is
 * reached here through the `state-paths` seam, so there is exactly one copy of
 * it: an explicit EASY_CONFIG_PATH always wins; an install that already has an
 * older-named config keeps that name; an install with no config at all is born
 * on the Easy name.
 *
 * This runs BEFORE the runtime, and that is why it matters. The seed lands
 * first, the runtime's own resolver then finds it and agrees with it -- so a
 * hardcoded name here decides the name for the life of the install. Until
 * 2026-09-03 this was `path.join(STATE_DIR, "<legacy>")`, and a fresh k8s
 * tenant was therefore born on the legacy name whatever the resolver would have
 * chosen.
 *
 * TWO roots are asked, not one. A container can hold an existing install's
 * config in the state dir the runtime reads OR in the legacy $HOME/.openclaw
 * tree that mergeStateTreesOnce() still reconciles from (the marker-less split
 * shape, the 1.1 census's F3). An older name in EITHER means "existing
 * install", and an existing install keeps its name -- renaming a live tenant's
 * config on the boot after an upgrade is exactly what the plan's 1.1 ruling
 * forbids.
 */
export function resolveContainerConfigFile(options = {}) {
  const env = options.env ?? process.env;
  const stateDir = options.stateDir ?? STATE_DIR;
  const configDir = options.configDir ?? CONFIG_DIR;
  if (env.EASY_CONFIG_PATH) return env.EASY_CONFIG_PATH;
  const older = [stateDir, configDir]
    .map((dir) => resolveConfigFilenameIn(dir, env))
    .find((name) => name !== EASY_CONFIG_FILENAME);
  return path.join(stateDir, older ?? EASY_CONFIG_FILENAME);
}

const CONFIG_FILE = resolveContainerConfigFile();
// Legacy home-tree config path. Kept only so the one-time reconciliation can
// preserve or promote it when needed, then leave a symlink for straggler readers.
const HOME_CONFIG_FILE = path.join(CONFIG_DIR, "openclaw.json");
const SEED_CONFIG = "/app/deploy/easy.json";
const TEMPLATES_DIR = "/app/deploy/templates";
const WORKSPACE_DIR = path.join(HOME, ".openclaw/workspaces/main");
// File-credential coding-harness homes we keep durable across pod rolls (~/.<name> ->
// PVC). claude=Claude Code, codex=Codex CLI -- bridged from the runtime's canonical
// OAuth (see runtime claude-cli-provision.ts). gemini is NOT here: it authenticates
// via the GEMINI_API_KEY spawn-env path (no on-disk login to persist).
const DURABLE_CLI_HOMES = [".claude", ".codex"];

/**
 * Boot re-assert of one harness's durable credential home. OPT-IN: only acts when a
 * tenant has set that harness up (the durable dir already exists, or a real ~/.<name>
 * is present to migrate). On k8s the pod home is ephemeral, so after a roll ~/.<name>
 * is gone while <stateDir>/<name> (PVC) survives -- recreate the symlink so acpx / the
 * CLI find the login immediately, before the runtime even starts. The runtime-side
 * bridge (provisionCliFromCanonical) creates this on first connect; this only
 * re-asserts it across rolls. Fully fault-isolated: NEVER throws out of boot (a throw
 * here would fail the whole box at start.sh).
 */
export function ensureCliHomeDurable(homeName, options = {}) {
  const stateName = homeName.replace(/^\./, "");
  const stateDir = options.stateDir ?? STATE_DIR;
  const home = options.home ?? HOME;
  const durableDir = path.join(stateDir, stateName);
  const homeDir = path.join(home, homeName);
  try {
    // Bare-metal: state lives under home -> home is durable, no symlink needed.
    const relativeState = path.relative(path.resolve(home), path.resolve(stateDir));
    if (
      relativeState === "" ||
      (!relativeState.startsWith("..") && !path.isAbsolute(relativeState))
    ) {
      return;
    }
    // Opt-in only: do nothing for tenants that never set this harness up.
    if (!fs.existsSync(durableDir) && !fs.existsSync(homeDir)) return;
    const result = migrateDirectoryToSymlink(homeDir, durableDir);
    if (result.status !== "already-linked" && result.status !== "absent") {
      console.log(`[cli-durable] ~/${homeName} -> ${durableDir} (${result.status})`);
    }
  } catch (err) {
    console.error(
      `[cli-durable] ${homeName} kept in place; migration will retry (non-fatal): ${err?.message || err}`,
    );
  }
}

/** Re-assert durability for every coding-harness CLI home. */
function ensureClaudeDirDurable() {
  for (const homeName of DURABLE_CLI_HOMES) ensureCliHomeDurable(homeName);
}

// ── Config seeding ─────────────────────────────────────────────────

function seedConfig() {
  const status = copyFileAtomicMissingOnly(SEED_CONFIG, CONFIG_FILE);
  if (status === "recovered") {
    console.log("Seeded initial config with default agent");
  }
}

// ── Auth profile centralisation ────────────────────────────────────
//
// ONE canonical file for the entire system. The runtime config uses
// agentDir under ~/.openclaw/agents/<name> while /data/state/agents/
// <name>/agent is legacy workspace state. Both trees must resolve to
// the same file to prevent cross-file credential divergence (Anthropic
// rotates refresh tokens, so separate copies revoke each other).

export function centraliseAuth(options = {}) {
  const home = options.home ?? HOME;
  const stateDir = options.stateDir ?? STATE_DIR;
  const canonicalDir = path.join(home, ".openclaw/agents/default/agent");
  const canonical = path.join(canonicalDir, "auth-profiles.json");
  try {
    normaliseCanonicalAuthProfileStore(canonical);
  } catch (err) {
    console.error(
      `[auth-centralise] canonical store is unreadable; every existing store was left untouched: ${err?.message || err}`,
    );
    return { linked: 0, failed: 1, collisions: 0 };
  }

  const targets = new Set();
  let linked = 0;
  let failed = 0;
  let collisions = 0;

  // Link /data/state/agents/*/agent/auth-profiles.json
  const stateAgentsDir = path.join(stateDir, "agents");
  try {
    if (fs.existsSync(stateAgentsDir)) {
      for (const entry of fs.readdirSync(stateAgentsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        targets.add(path.join(stateAgentsDir, entry.name, "agent/auth-profiles.json"));
      }
    }
  } catch (err) {
    failed += 1;
    console.error(
      `[auth-centralise] could not inspect state agent stores; existing files were left untouched: ${err?.message || err}`,
    );
  }

  // Link ~/.openclaw/agents/*/auth-profiles.json and ~/.openclaw/agents/*/agent/auth-profiles.json
  const easyAgentsDir = path.join(home, ".openclaw/agents");
  try {
    if (fs.existsSync(easyAgentsDir)) {
      for (const entry of fs.readdirSync(easyAgentsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const agentPath = path.join(easyAgentsDir, entry.name);

        // Top-level auth-profiles.json
        targets.add(path.join(agentPath, "auth-profiles.json"));

        // agent/ subdir (skip the canonical file itself)
        const sub = path.join(agentPath, "agent/auth-profiles.json");
        if (fs.existsSync(path.join(agentPath, "agent"))) {
          targets.add(sub);
        }
      }
    }
  } catch (err) {
    failed += 1;
    console.error(
      `[auth-centralise] could not inspect HOME agent stores; existing files were left untouched: ${err?.message || err}`,
    );
  }

  for (const target of targets) {
    if (path.resolve(target) === path.resolve(canonical)) continue;
    try {
      const result = centraliseAuthProfileFile(target, canonical);
      collisions += result.collisions.length;
      if (result.status !== "already-linked") linked += 1;
    } catch (err) {
      failed += 1;
      console.error(
        `[auth-centralise] kept ${target} untouched; migration will retry: ${err?.message || err}`,
      );
    }
  }

  // Metadata can point at a profile supplied by a later candidate store, so
  // prune it only after the complete scan. If any candidate could not be read
  // or linked, keep the metadata unchanged and retry the whole repair at the
  // next boot rather than guessing that its profile is gone.
  if (failed === 0) {
    try {
      reconcileCanonicalAuthProfileStore(canonical);
    } catch (err) {
      failed += 1;
      console.error(
        `[auth-centralise] canonical metadata reconciliation will retry: ${err?.message || err}`,
      );
    }
  }

  const conflictSummary =
    collisions > 0
      ? `; preserved ${collisions} colliding credential(s) under recovery profile ids`
      : "";
  console.log(
    `Auth centralisation checked ${targets.size} path(s): ${linked} linked, ${failed} kept for retry${conflictSummary}`,
  );
  return { linked, failed, collisions };
}

// ── Workspace template seeding ─────────────────────────────────────
//
// Seeds custom templates before the runtime creates defaults.
// writeFileIfMissing in Easy means our files take precedence if
// placed first. Skip BOOTSTRAP.md if onboarding is already complete.

function seedTemplates() {
  fs.mkdirSync(WORKSPACE_DIR, { recursive: true });

  const stateFile = path.join(WORKSPACE_DIR, ".openclaw/workspace-state.json");
  let onboardingDone = false;
  try {
    const state = fs.readFileSync(stateFile, "utf-8");
    onboardingDone = state.includes('"setupCompletedAt"');
  } catch {
    /* no state file yet */
  }

  if (!fs.existsSync(TEMPLATES_DIR)) return;

  for (const name of fs.readdirSync(TEMPLATES_DIR)) {
    const src = path.join(TEMPLATES_DIR, name);
    if (!fs.statSync(src).isFile()) continue;

    if (onboardingDone && name === "BOOTSTRAP.md") {
      console.log("Skipping BOOTSTRAP.md (onboarding complete)");
      continue;
    }

    const dest = path.join(WORKSPACE_DIR, name);
    if (!fs.existsSync(dest)) {
      console.log(`Seeding workspace template: ${name}`);
      fs.copyFileSync(src, dest);
    }
  }
}

// ── Auto-install bundled extensions ───────────────────────────────
//
// Extensions ship in the image at /app/extensions/<name>/ but need
// node_modules installed at /data/state/extensions/<name>/ (persistent
// volume). Easy reconciles plugin paths and allow/entry records under the
// shared config transaction before plugin discovery.

import { execSync } from "child_process";

const AUTO_INSTALL_EXTENSIONS = ["whatsapp"];
const MANAGED_EXTENSION_ROOT = "/app/dist/extensions";

function installExtensions() {
  const extStateDir = path.join(STATE_DIR, "extensions");
  fs.mkdirSync(extStateDir, { recursive: true });

  for (const ext of AUTO_INSTALL_EXTENSIONS) {
    const src = `/app/extensions/${ext}`;
    const dist = `${MANAGED_EXTENSION_ROOT}/${ext}`;
    const preferredPath = fs.existsSync(dist) ? dist : src;
    const dst = path.join(extStateDir, ext);

    if (!fs.existsSync(preferredPath)) {
      console.log(`Extension ${ext}: source not found at ${preferredPath}, skipping`);
      continue;
    }

    if (preferredPath === dist) {
      // If a stale source copy exists under /data/state/extensions, remove it.
      // Global plugin discovery prioritises that directory and would otherwise
      // override the bundled plugin with TypeScript sources, causing cold Jiti
      // compilation spikes on first boot.
      if (fs.existsSync(dst)) {
        fs.rmSync(dst, { recursive: true, force: true });
        console.log(`Extension ${ext}: removed stale state override ${dst}`);
      }
      console.log(`Extension ${ext}: using prebuilt dist bundle at ${dist}`);
    } else {
      // Fallback for environments that do not ship prebuilt dist bundles.
      if (!fs.existsSync(path.join(dst, "node_modules"))) {
        console.log(`Installing extension: ${ext}`);
        if (!fs.existsSync(dst)) {
          fs.cpSync(src, dst, { recursive: true });
        }
        try {
          execSync("npm install --omit=dev --no-audit --no-fund", {
            cwd: dst,
            stdio: ["pipe", "pipe", "pipe"],
            timeout: 60_000,
          });
          console.log(`Extension ${ext}: installed`);
        } catch (err) {
          console.error(`Extension ${ext}: npm install failed: ${err.message}`);
          continue;
        }
      }

      // Ensure the compiled .js entry point is accessible at the state path.
      // Our whatsapp_connect tool uses createRequire() which can only load .js.
      const distEntry = `${MANAGED_EXTENSION_ROOT}/${ext}/login-qr-api.js`;
      const stateEntry = path.join(dst, "login-qr-api.js");
      if (fs.existsSync(distEntry) && !fs.existsSync(stateEntry)) {
        try {
          fs.symlinkSync(distEntry, stateEntry);
          console.log(`Extension ${ext}: symlinked login-qr-api.js from dist`);
        } catch {
          // best effort
        }
      }
    }
  }
}

// ── Pin image-bundled plugins as the sole winners ─────────────────
//
// Guard for GFrenk (issue #76): a failed upgrade can leave an OLD copy of a
// first-party plugin on the PVC plus a config/discovery reference to it, which
// OVERRIDES the /app copy baked into the image (config/global origin both outrank
// bundled). pinBundledPlugins enforces "the image owns these ids" on every boot.
// The implementation lives in a sibling LF module so it can be unit-tested.
//
// Overridable so the path can be redirected away from /app in tests.
const BUNDLED_PLUGIN_ROOT = process.env.EASY_BUNDLED_PLUGIN_ROOT || "/app";
const BUNDLED_PLUGIN_ROOTS = [
  // team-orchestration left this list with THE FLIP (plugin-migration chunk
  // 23): /app/team-orchestration is pre-flight scripts only since ruling R4
  // moved the content to /app/assets (no manifest to key on),
  // and a stale PVC copy is refused at the id level by the plugin loader's
  // RETIRED_PLUGIN_IDS guard, with container-bootstrap scrubbing its load
  // paths per boot.
  // The email channel and easy-models are bundled runtime extensions, so the
  // image root the sweep keys on is their compiled dist tree, the same root the
  // runtime's container reconcile detects them under. easy-models joined them
  // in plugin-migration chunk 11; keying it on /app/easy-models after that
  // would stop the #76 guard quarantining a stale PVC copy, because the path
  // the guard compares against would no longer exist in the image.
  path.join(BUNDLED_PLUGIN_ROOT, "dist", "extensions", "email"),
  path.join(BUNDLED_PLUGIN_ROOT, "dist", "extensions", "easy-models"),
];
// The single directory openclaw auto-discovers as "global" origin. It mirrors
// openclaw resolveConfigDir(): $EASY_STATE_DIR/extensions when the state dir
// is set (containers -> /data/state/extensions), else $HOME/.openclaw/extensions.
// Tracking that resolution exactly means we only ever quarantine a copy in the
// dir the runtime would actually load from, never an unrelated tree.
const OPENCLAW_GLOBAL_EXTENSIONS = path.join(
  process.env.EASY_STATE_DIR?.trim() || CONFIG_DIR,
  "extensions",
);
const EXTENSION_DISCOVERY_ROOTS = [OPENCLAW_GLOBAL_EXTENSIONS];

function pinBundledPluginsForThisHost() {
  pinBundledPlugins({
    bundledRoots: BUNDLED_PLUGIN_ROOTS,
    discoveryRoots: EXTENSION_DISCOVERY_ROOTS,
  });
}

// ── One-time state-tree merge ──────────────────────────────────────
//
// Historically docker-setup wrote the runtime config to
// $HOME/.openclaw/openclaw.json while the runtime (with EASY_STATE_DIR set)
// reads $STATE_DIR/openclaw.json -- two divergent config files that drifted.
// This one-time, gated, non-destructive reconciliation keeps an existing
// state-dir config wholly authoritative, backs up both originals, and leaves a
// symlink so the home path resolves to the same file forever.
//
// Gated by its own marker so it runs exactly once, independent of first-run.
// Bump the -vN suffix if a revised merge ever needs to re-run.
function backupForMerge(absPath, label, backupDir) {
  if (!fs.existsSync(absPath)) return;
  const sourceStat = fs.lstatSync(absPath);
  if (!sourceStat.isFile() || sourceStat.isSymbolicLink()) {
    throw new Error(`refusing to back up non-regular config path ${absPath}`);
  }
  const extension = path.extname(label);
  const stem = extension ? label.slice(0, -extension.length) : label;
  let generation = 1;
  while (true) {
    const filename = generation === 1 ? label : `${stem}.recovered-${generation}${extension}`;
    const destination = path.join(backupDir, filename);
    try {
      const destinationStat = fs.lstatSync(destination);
      if (
        destinationStat.isFile() &&
        fs.readFileSync(absPath).equals(fs.readFileSync(destination))
      ) {
        return destination;
      }
      generation += 1;
      continue;
    } catch (error) {
      if (error?.code !== "ENOENT") {
        generation += 1;
        continue;
      }
    }
    if (copyFileAtomicMissingOnly(absPath, destination) === "recovered") {
      return destination;
    }
    // Another process won the no-clobber publication race. Re-check that
    // generation and choose another name if its bytes differ.
  }
}

export function mergeStateTreesOnce(options = {}) {
  const stateDir = options.stateDir ?? STATE_DIR;
  const configFile = options.configFile ?? CONFIG_FILE;
  const homeConfigFile = options.homeConfigFile ?? HOME_CONFIG_FILE;
  const markerPath = options.markerPath ?? path.join(stateDir, ".state-merge-v2.done");
  const backupDir = options.backupDir ?? path.join(stateDir, ".merge-backup-v2");
  if (fs.existsSync(markerPath)) return;
  let complete = true;

  // No divergence to fix when the home path and the resolved config path are the
  // same file (e.g. EASY_STATE_DIR unset). Just stamp the marker.
  const sameTarget = path.resolve(homeConfigFile) === path.resolve(configFile);
  if (!sameTarget) {
    const homeExists = fs.existsSync(homeConfigFile);
    const stateExists = fs.existsSync(configFile);

    if (homeExists) {
      fs.mkdirSync(path.dirname(configFile), { recursive: true });
      let reconciled = false;
      let compatibilityLinkNeeded = true;
      try {
        if (stateExists) {
          const stateStat = fs.lstatSync(configFile);
          const homeStat = fs.lstatSync(homeConfigFile);
          if (!stateStat.isFile() || stateStat.isSymbolicLink()) {
            throw new Error(`canonical state config is not a regular file: ${configFile}`);
          }
          if (homeStat.isSymbolicLink()) {
            if (fs.realpathSync(homeConfigFile) !== fs.realpathSync(configFile)) {
              throw new Error(`legacy home config points to a different file: ${homeConfigFile}`);
            }
            compatibilityLinkNeeded = false;
            console.log(
              `[state-merge] config reconciliation source=${homeConfigFile} sourceBytes=${homeStat.size} ` +
                `destination=${configFile} destinationBytes=${stateStat.size} ` +
                "decision=already-linked sourceBackup=none destinationBackup=none",
            );
          } else {
            if (!homeStat.isFile()) {
              throw new Error(`legacy home config is not a regular file: ${homeConfigFile}`);
            }
            // State is the current runtime authority. Missing keys may represent
            // deliberate removals, so never resurrect them from a stale HOME copy.
            JSON.parse(fs.readFileSync(configFile, "utf-8"));
            JSON.parse(fs.readFileSync(homeConfigFile, "utf-8"));
            const destinationBackup = backupForMerge(configFile, "state-openclaw.json", backupDir);
            const sourceBackup = backupForMerge(homeConfigFile, "home-openclaw.json", backupDir);
            console.log(
              `[state-merge] config reconciliation source=${homeConfigFile} sourceBytes=${homeStat.size} ` +
                `destination=${configFile} destinationBytes=${stateStat.size} ` +
                `decision=retained-destination sourceBackup=${sourceBackup} ` +
                `destinationBackup=${destinationBackup}`,
            );
          }
        } else {
          // Only the legacy home config was observed: publish it missing-only.
          // A concurrent gateway/repair writer that creates the canonical file
          // wins; this migration must never replace that newer authority.
          const homeStat = fs.lstatSync(homeConfigFile);
          if (!homeStat.isFile() || homeStat.isSymbolicLink()) {
            throw new Error(`legacy home config is not a regular file: ${homeConfigFile}`);
          }
          JSON.parse(fs.readFileSync(homeConfigFile, "utf-8"));
          const sourceBackup = backupForMerge(homeConfigFile, "home-openclaw.json", backupDir);
          const publication = copyFileAtomicMissingOnly(homeConfigFile, configFile);
          const stateStat = fs.lstatSync(configFile);
          console.log(
            `[state-merge] config reconciliation source=${homeConfigFile} sourceBytes=${homeStat.size} ` +
              `destination=${configFile} destinationBytes=${stateStat.size} ` +
              `decision=${publication === "recovered" ? "promoted-source" : "retained-concurrent-destination"} ` +
              `sourceBackup=${sourceBackup} destinationBackup=none`,
          );
        }
        JSON.parse(fs.readFileSync(configFile, "utf-8"));
        reconciled = true;
      } catch (err) {
        complete = false;
        console.log(`[state-merge] config reconciliation deferred; both paths were kept: ${err}`);
      }

      if (reconciled && compatibilityLinkNeeded) {
        try {
          replacePathWithSymlink(homeConfigFile, configFile);
          console.log(`[state-merge] symlinked ${homeConfigFile} -> ${configFile}`);
        } catch (err) {
          complete = false;
          console.log(`[state-merge] could not symlink home config; source was restored: ${err}`);
        }
      }
    } else if (stateExists) {
      try {
        const stateStat = fs.lstatSync(configFile);
        if (!stateStat.isFile() || stateStat.isSymbolicLink()) {
          throw new Error(`canonical state config is not a regular file: ${configFile}`);
        }
        JSON.parse(fs.readFileSync(configFile, "utf-8"));
        replacePathWithSymlink(homeConfigFile, configFile);
        console.log(
          `[state-merge] config reconciliation source=${homeConfigFile} sourceBytes=0 ` +
            `destination=${configFile} destinationBytes=${stateStat.size} ` +
            "decision=linked-missing-source sourceBackup=none destinationBackup=none",
        );
      } catch (err) {
        complete = false;
        console.log(
          `[state-merge] home compatibility link deferred; state config was kept: ${err}`,
        );
      }
    } else {
      // First boot seeds the state config later in main(). Do not stamp a
      // completion marker before that file exists; main retries immediately
      // after seeding so the compatibility link is still created this boot.
      complete = false;
      console.log("[state-merge] no config exists yet; deferring until initial config seed");
    }
  }

  if (!complete) {
    console.log("[state-merge] incomplete; marker not written and migration will retry next boot");
    return;
  }
  fs.mkdirSync(stateDir, { recursive: true });
  try {
    writeJsonFileAtomic(markerPath, { completedAt: new Date().toISOString() });
    console.log("[state-merge] complete (marker written)");
  } catch (error) {
    console.log(`[state-merge] complete but marker unavailable; startup will continue: ${error}`);
  }
}

// ── One-time historical-path recovery sweep ──────────────────────
//
// Several older callers wrote a small number of durable files under
// $HOME/.openclaw even when EASY_STATE_DIR pointed elsewhere. Recover only
// paths whose old writer and new reader are both known. In particular, do not
// copy transient active-run state, authoritative runtime databases, agent
// sessions, or the intentional HOME credential/workspace/skills trees: doing so
// could resurrect stale state or duplicate plaintext credentials. This is a
// fail-open sweep: every source is preserved, destination files are never
// overwritten, individual failures are logged without paths or contents, and
// the completion marker is written after the attempt so a bad file cannot add
// recurring boot work.
// Bumped to v2 (2026-08-19) to pick up the services.json entry below. The sweep
// is missing-only -- it publishes with link() and returns "retained" on EEXIST --
// so re-running it is a no-op for everything v1 already recovered.
const HISTORICAL_PATH_RECOVERY_MARKER = path.join(STATE_DIR, ".historical-path-recovery-v2.done");

// The V8 compile cache used to live on the state volume (Dockerfile set
// NODE_COMPILE_CACHE=$EASY_STATE_DIR/.node-compile-cache; bare metal set the
// same var in its systemd unit). Reading it back over a network-backed disk
// cost about nine seconds of every boot while saving no measurable compile
// work, and it had grown to 30k files and 541MB on one tenant. The var is gone,
// so Node keeps the cache container-local and this directory is now dead
// weight: nothing reads it, and it is regenerable by definition.
//
// Deleting a whole tree at boot is exactly the kind of work that has bitten
// this file before, so the guards are deliberate rather than defensive:
//
//   - the path is DERIVED from the resolved state dir, never from
//     NODE_COMPILE_CACHE, which an operator may have pointed anywhere;
//   - the basename must be exactly ".node-compile-cache", so a mis-resolved
//     STATE_DIR cannot turn this into a delete of something else;
//   - lstat must report a real directory, so a symlink cannot walk the delete
//     out of the state dir;
//   - the marker is written after the attempt, so a directory we cannot remove
//     costs one boot rather than every boot.
export function removeStateDirCompileCacheOnce(options = {}) {
  const stateDir = options.stateDir ?? STATE_DIR;
  const markerPath = options.markerPath ?? path.join(stateDir, ".compile-cache-cleanup-v1.done");
  if (fs.existsSync(markerPath)) return;

  const target = path.join(stateDir, ".node-compile-cache");
  let removed = false;
  let detail = "absent";

  try {
    if (path.basename(target) !== ".node-compile-cache") {
      detail = "refused: unexpected basename";
    } else {
      let entry = null;
      try {
        entry = fs.lstatSync(target);
      } catch {
        entry = null; // absent; fall through and stamp the marker
      }
      if (entry?.isSymbolicLink()) {
        detail = "refused: symlink";
      } else if (entry?.isDirectory()) {
        const files = countTreeEntries(target);
        fs.rmSync(target, { recursive: true, force: true });
        removed = true;
        detail = `removed ${files} entr${files === 1 ? "y" : "ies"}`;
      } else if (entry) {
        detail = "refused: not a directory";
      }
    }
  } catch (error) {
    detail = `failed: ${error?.code ?? "unknown"}`;
  }

  try {
    fs.writeFileSync(markerPath, new Date().toISOString());
  } catch {
    // A marker we cannot write means one more attempt next boot, which is
    // harmless: the removal is idempotent and the tree is already gone.
  }

  if (removed || detail.startsWith("refused") || detail.startsWith("failed")) {
    console.log(`[compile-cache] state-volume cache: ${detail}`);
  }
}

// Counts entries without following symlinks, purely so the log line can say how
// much was reclaimed. Any failure returns what it has -- this must never be the
// reason a cleanup does not run.
function countTreeEntries(root) {
  let count = 0;
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      count += 1;
      if (entry.isDirectory()) stack.push(path.join(dir, entry.name));
    }
  }
  return count;
}

function isVaultNativeInstallation() {
  try {
    const marker = JSON.parse(
      fs.readFileSync(path.join(STATE_DIR, "vault-installation.json"), "utf8"),
    );
    return marker?.profile === "vault-native";
  } catch {
    // Missing or uncertain installation metadata keeps the compatibility path.
    return false;
  }
}

function logRecoveryStats(label, stats) {
  const attempted = stats.recovered + stats.retained + stats.skippedLinks + stats.failed;
  if (attempted === 0) return;
  console.log(
    `[path-recovery] ${label}: recovered=${stats.recovered} retained=${stats.retained} skippedLinks=${stats.skippedLinks} failed=${stats.failed}`,
  );
}

function recoverHistoricalPathsOnce() {
  if (fs.existsSync(HISTORICAL_PATH_RECOVERY_MARKER)) return;
  if (isVaultNativeInstallation()) {
    const result = runOneTimeFilesystemRecovery({
      markerPath: HISTORICAL_PATH_RECOVERY_MARKER,
      entries: [],
    });
    if (result.status === "completed" && result.markerWritten) {
      console.log("[path-recovery] skipped for vault-native installation; marker written");
    } else if (result.status === "completed") {
      console.log(
        "[path-recovery] vault-native skip marker could not be written; startup will continue",
      );
    }
    return;
  }

  const entries = [];
  const preflightFailures = [];

  if (path.resolve(CONFIG_DIR) !== path.resolve(STATE_DIR)) {
    // operator.json was historically HOME-owned. Its current store also has a
    // runtime fallback, but recovering the missing canonical copy here keeps
    // every later reader and writer on one path.
    entries.push({
      kind: "file",
      source: path.join(CONFIG_DIR, "operator.json"),
      target: path.join(STATE_DIR, "operator.json"),
      label: "operator config",
    });

    // services.json is the agent-maintained registry of everything hosted on the
    // instance. The nano-services skill told agents to write it under HOME until
    // 2026-08-18, while the system prompt has always listed it under the State
    // directory. A read-only fleet audit found the HOME copy on 4 of 21 sampled
    // tenants, holding live service records (one describing a running http
    // server) with no State copy. Recover the missing canonical copy so the
    // registry the agent reads is the registry it wrote.
    entries.push({
      kind: "file",
      source: path.join(CONFIG_DIR, "services.json"),
      target: path.join(STATE_DIR, "services.json"),
      label: "service registry",
    });

    // The pre-SQLite orchestration service wrote one JSON family per job under
    // HOME. The current importer reads beside the state-owned orchestration DB,
    // so recover only those regular JSON records and leave the originals.
    try {
      const legacyJobsDir = path.join(CONFIG_DIR, "jobs");
      for (const entry of fs.readdirSync(legacyJobsDir, { withFileTypes: true })) {
        if (!entry.name.endsWith(".json")) continue;
        entries.push({
          kind: "file",
          source: path.join(legacyJobsDir, entry.name),
          target: path.join(STATE_DIR, "jobs", entry.name),
          label: "legacy job records",
        });
      }
    } catch (error) {
      if (error?.code !== "ENOENT") preflightFailures.push("legacy job records");
    }

    // Older OAuth refresh logging used either this Docker-specific PVC root or
    // the HOME tree. Preserve both as missing-only sources, without assuming
    // that STATE_DIR is /data/state.
    const resolvedOAuthDebugLog = path.join(STATE_DIR, "oauth-debug.log");
    for (const historicalOAuthDebugLog of [
      "/data/oauth-debug.log",
      path.join(CONFIG_DIR, "oauth-debug.log"),
    ]) {
      if (path.resolve(historicalOAuthDebugLog) === path.resolve(resolvedOAuthDebugLog)) {
        continue;
      }
      entries.push({
        kind: "file",
        source: historicalOAuthDebugLog,
        target: resolvedOAuthDebugLog,
        label: "OAuth diagnostics",
      });
    }
  }

  const result = runOneTimeFilesystemRecovery({
    markerPath: HISTORICAL_PATH_RECOVERY_MARKER,
    entries,
    preflightFailures,
  });
  if (result.status === "already-complete") return;
  for (const [label, stats] of Object.entries(result.labels)) {
    logRecoveryStats(label, stats);
  }
  const { total } = result;
  if (result.markerWritten) {
    console.log(
      `[path-recovery] sweep complete: recovered=${total.recovered} retained=${total.retained} skippedLinks=${total.skippedLinks} failed=${total.failed}`,
    );
  } else {
    console.log(
      "[path-recovery] sweep completed but its marker could not be written; startup will continue",
    );
  }
}

// One-time recovery of the plugin's orchestration.db (jobs, session_index,
// the chat-history byte-offset index, pinned sessions, nudge state) from the
// legacy $HOME/.openclaw/jobs tree into the state dir the plugin now resolves
// via statePath(). Hosts where $HOME/.openclaw != EASY_STATE_DIR (every k8s
// tenant) otherwise kept this DB in a different tree from everything else the
// runtime persists. A SQLite backup snapshot folds any committed WAL contents
// into one verified database file, publishes it without clobbering a target,
// and leaves the complete legacy family untouched. Marker-gated so it runs
// exactly once, independent of first-run; bump the -vN suffix if a revised
// recovery must re-run. The legacy path is recovery input only: runtime never
// opens it after this preflight.
async function snapshotSqliteMissingOnly(source, target) {
  const { backup, DatabaseSync } = await import("node:sqlite");
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const snapshot = path.join(
    path.dirname(target),
    `.${path.basename(target)}.${process.pid}.${Date.now()}.snapshot`,
  );
  let sourceUsable = false;
  try {
    let sourceDb;
    try {
      sourceDb = new DatabaseSync(source, { readOnly: true });
      const sourceRows = sourceDb.prepare("PRAGMA quick_check").all();
      if (sourceRows.length !== 1 || sourceRows[0]?.quick_check !== "ok") {
        throw new Error("legacy SQLite quick_check failed");
      }
      sourceUsable = true;
      await backup(sourceDb, snapshot);
    } finally {
      try {
        sourceDb?.close();
      } catch {}
    }
    const snapshotStat = fs.statSync(snapshot);
    const sourceStat = fs.statSync(source);
    fs.chmodSync(snapshot, sourceStat.mode & 0o777);
    const checkDb = new DatabaseSync(snapshot, { readOnly: true });
    try {
      const rows = checkDb.prepare("PRAGMA quick_check").all();
      if (rows.length !== 1 || rows[0]?.quick_check !== "ok") {
        throw new Error("SQLite snapshot quick_check failed");
      }
    } finally {
      checkDb.close();
    }
    if (snapshotStat.size === 0) throw new Error("SQLite snapshot is empty");
    return copyFileAtomicMissingOnly(snapshot, target);
  } catch (error) {
    if (error && typeof error === "object") error.sourceUsable = sourceUsable;
    throw error;
  } finally {
    try {
      fs.rmSync(snapshot, { force: true });
    } catch {}
  }
}

async function assertSqliteUsable(filePath, label) {
  const stat = fs.lstatSync(filePath);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`${label} SQLite database is not a regular file`);
  }
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(filePath, { readOnly: true });
  try {
    const rows = database.prepare("PRAGMA quick_check").all();
    if (rows.length !== 1 || rows[0]?.quick_check !== "ok") {
      throw new Error(`${label} SQLite quick_check failed`);
    }
  } finally {
    database.close();
  }
}

export const ORCHESTRATION_DB_MANUAL_RECOVERY_CODE = "ORCHESTRATION_DB_MANUAL_RECOVERY_REQUIRED";

function refuseInvalidCanonicalOrchestrationDb() {
  console.error(
    "[orch-db-migrate] FATAL: canonical State orchestration database failed validation. Canonical and historical database files were preserved unchanged; automatic replacement was refused to prevent data loss. Manual recovery is required before startup can continue.",
  );
  const error = new Error(
    "canonical State orchestration database failed validation; manual recovery required",
  );
  error.code = ORCHESTRATION_DB_MANUAL_RECOVERY_CODE;
  throw error;
}

export async function migrateOrchestrationDbOnce(options = {}) {
  const home = options.home ?? HOME;
  const stateDir = options.stateDir ?? STATE_DIR;
  const markerPath = options.markerPath ?? path.join(stateDir, ".orchestration-db-migrate-v2.done");
  if (fs.existsSync(markerPath)) return { status: "already-complete" };

  const legacyDb = path.join(home, ".openclaw", "jobs", "orchestration.db");
  const stateDb = path.join(stateDir, "jobs", "orchestration.db");
  let outcome = "absent";
  let failed = 0;
  let sourceUsable = null;
  let targetUsable = null;
  try {
    if (path.resolve(legacyDb) === path.resolve(stateDb)) {
      if (fs.existsSync(stateDb)) {
        try {
          await assertSqliteUsable(stateDb, "state");
          targetUsable = true;
          outcome = "same-path-retained";
        } catch {
          targetUsable = false;
          refuseInvalidCanonicalOrchestrationDb();
        }
      } else {
        outcome = "same-path";
      }
    } else if (fs.existsSync(stateDb)) {
      try {
        await assertSqliteUsable(stateDb, "state");
        targetUsable = true;
        outcome = "target-retained";
      } catch {
        targetUsable = false;
        refuseInvalidCanonicalOrchestrationDb();
      }
    } else {
      let legacyStat;
      try {
        legacyStat = fs.lstatSync(legacyDb);
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
      }
      if (legacyStat?.isSymbolicLink()) {
        outcome = "link-preserved";
      } else if (legacyStat && !legacyStat.isFile()) {
        throw new Error("legacy orchestration database is not a regular file");
      } else if (legacyStat) {
        outcome = await snapshotSqliteMissingOnly(legacyDb, stateDb);
        sourceUsable = true;
        try {
          await assertSqliteUsable(stateDb, "state");
          targetUsable = true;
        } catch {
          targetUsable = false;
          refuseInvalidCanonicalOrchestrationDb();
        }
      }
    }
  } catch (error) {
    if (error?.code === ORCHESTRATION_DB_MANUAL_RECOVERY_CODE) throw error;
    failed = 1;
    if (error && typeof error === "object" && "sourceUsable" in error) {
      sourceUsable = error.sourceUsable === true;
    }
    outcome = "source-preserved-after-failure";
    console.log(`[orch-db-migrate] recovery failed; legacy database preserved: ${error}`);
  }

  let markerWritten = false;
  try {
    writeJsonFileAtomic(markerPath, {
      completedAt: new Date().toISOString(),
      outcome,
      failed,
      sourceUsable,
      targetUsable,
    });
    markerWritten = true;
  } catch (error) {
    console.log(`[orch-db-migrate] completion marker unavailable; startup will continue: ${error}`);
  }
  if (failed === 0) {
    console.log(`[orch-db-migrate] recovery complete (${outcome}); legacy database preserved`);
  }
  return { status: "completed", markerWritten, outcome, failed, sourceUsable, targetUsable };
}

// ── Main ───────────────────────────────────────────────────────────

async function main() {
  const SETUP_MARKER = path.join(STATE_DIR, ".setup-done");
  const isFirstRun = !fs.existsSync(SETUP_MARKER);

  // One-time reconciliation of the legacy $HOME/.openclaw config tree into the
  // state-dir tree the runtime reads. Runs before seed, gated by its own
  // marker, regardless of first-run status.
  mergeStateTreesOnce();
  // Recover files stranded by historical HOME-vs-state path bypasses. This is
  // deliberately fail-open and marks the sweep complete after one attempt.
  recoverHistoricalPathsOnce();
  // Recover the plugin DB from the legacy $HOME/.openclaw/jobs tree into the
  // state dir (once). Must run before the gateway/plugin opens the DB.
  await migrateOrchestrationDbOnce();
  // Drop the compile cache the state volume used to carry. Regenerable, and the
  // Dockerfile no longer points Node at it.
  removeStateDirCompileCacheOnce();

  if (isFirstRun) {
    console.log("Running pre-flight setup...");

    seedConfig();
    mergeStateTreesOnce();

    // Ensure agent state directory exists
    fs.mkdirSync(path.join(STATE_DIR, "agents/main/agent"), { recursive: true });

    centraliseAuth();
    ensureClaudeDirDurable();
    installExtensions();
    pinBundledPluginsForThisHost();
    seedTemplates();

    fs.writeFileSync(SETUP_MARKER, new Date().toISOString());
    console.log("Pre-flight setup complete.");
  } else {
    // Config recovery and mutation are Easy-owned. This preflight only
    // re-asserts filesystem state and quarantines image-plugin shadows.
    centraliseAuth();
    ensureClaudeDirDurable();
    installExtensions();
    pinBundledPluginsForThisHost();
    console.log("Pre-flight setup (fast path).");
  }
}

// Run only when invoked directly (node docker-setup.mjs). Importing the module
// for tests must not trigger setup against the host filesystem.
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    await main();
  } catch (err) {
    // Any failure here leaves the instance part-configured. Concretely: an
    // EACCES in seedTemplates() before BOOTSTRAP.md lands makes the onboarding
    // gate read the tenant as already onboarded, so first-run setup is
    // silently skipped (tenant b4c5d6e8). Exit non-zero -- start.sh refuses
    // to start the runtime and the container restart retries a clean boot.
    console.error(`[docker-setup] FATAL: pre-flight setup failed: ${err?.stack ?? err}`);
    process.exit(1);
  }
}
