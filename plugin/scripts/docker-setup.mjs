#!/usr/bin/env node
/**
 * docker-setup.mjs -- Pre-flight setup for the Easy container.
 *
 * Runs BEFORE the gateway starts (called from deploy/start.sh).
 * Handles config seeding/migration, auth centralisation, workspace
 * template seeding, and config sanitisation -- everything that used
 * to be inline shell + node -e hacks in start.sh.
 *
 * Expects to run as the `node` user (chown is handled by start.sh
 * before this script is invoked).
 *
 * STATE DIR vs CONFIG FILE (read this before touching paths):
 *   - The "state dir" is OPENCLAW_STATE_DIR (=/data/state in the image). It is
 *     the root for gateway-owned runtime state: the config file, devices/,
 *     agents/, state credentials, canvas/, cron/, identity/, sessions, etc.
 *     Workspaces, installed skills, canonical auth and legacy user-prompt
 *     credentials have intentional HOME/platform-resolved locations.
 *   - The config file openclaw.json lives INSIDE the state dir. openclaw resolves
 *     it as OPENCLAW_CONFIG_PATH ?? $OPENCLAW_STATE_DIR/openclaw.json ??
 *     $HOME/.openclaw/openclaw.json (openclaw/src/config/paths.ts).
 *   This script used to write the config under $HOME/.openclaw while the gateway
 *   read it from $OPENCLAW_STATE_DIR -- two divergent files. CONFIG_FILE below now
 *   mirrors openclaw's resolution; mergeStateTreesOnce() reconciles the legacy
 *   home path with the authoritative state copy once. NEVER hardcode
 *   $HOME/.openclaw/openclaw.json.
 */

import * as fs from "fs";
import * as path from "path";
import { pathToFileURL } from "url";
import { pinBundledPlugins } from "./pin-bundled-plugins.mjs";
import { computeBundledSafeAllow } from "./plugins-allow.mjs";
import {
  centraliseAuthProfileFile,
  copyFileAtomicMissingOnly,
  migrateDirectoryToSymlink,
  normaliseCanonicalAuthProfileStore,
  reconcileCanonicalAuthProfileStore,
  replacePathWithSymlink,
  runOneTimeFilesystemRecovery,
  writeJsonFileAtomic,
} from "../shared/filesystem-migrations.mjs";

const HOME = process.env.HOME || "/home/node";
const CONFIG_DIR = path.join(HOME, ".openclaw");
const STATE_DIR = process.env.OPENCLAW_STATE_DIR || "/data/state";
// The gateway (openclaw) resolves its config to $OPENCLAW_STATE_DIR/openclaw.json
// (see openclaw src/config/paths.ts -> resolveCanonicalConfigPath, which honours
// OPENCLAW_CONFIG_PATH then falls back to $OPENCLAW_STATE_DIR/openclaw.json).
// docker-setup MUST read/write that SAME file. It historically wrote
// $HOME/.openclaw/openclaw.json, which the gateway never reads when
// OPENCLAW_STATE_DIR is set -- the root cause of the two divergent config trees.
const CONFIG_FILE = process.env.OPENCLAW_CONFIG_PATH || path.join(STATE_DIR, "openclaw.json");
// Legacy home-tree config path. Kept only so the one-time reconciliation can
// preserve or promote it when needed, then leave a symlink for straggler readers.
const HOME_CONFIG_FILE = path.join(CONFIG_DIR, "openclaw.json");
const SEED_CONFIG = "/app/deploy/openclaw.json";
const TEMPLATES_DIR = "/app/deploy/templates";
const WORKSPACE_DIR = path.join(HOME, ".openclaw/workspaces/main");
// File-credential coding-harness homes we keep durable across pod rolls (~/.<name> ->
// PVC). claude=Claude Code, codex=Codex CLI -- bridged from the gateway's canonical
// OAuth (see easyclaw claude-cli-provision.ts). gemini is NOT here: it authenticates
// via the GEMINI_API_KEY spawn-env path (no on-disk login to persist).
const DURABLE_CLI_HOMES = [".claude", ".codex"];

/**
 * Boot re-assert of one harness's durable credential home. OPT-IN: only acts when a
 * tenant has set that harness up (the durable dir already exists, or a real ~/.<name>
 * is present to migrate). On k8s the pod home is ephemeral, so after a roll ~/.<name>
 * is gone while <stateDir>/<name> (PVC) survives -- recreate the symlink so acpx / the
 * CLI find the login immediately, before the gateway even starts. The gateway-side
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

// ── Atomic config writer (#73) ─────────────────────────────────────
//
// Every openclaw.json write here goes through this: snapshot the current file
// to a date-stamped .bak, then write atomically (temp + rename) so a crash or a
// race never leaves the half-written / trailing-garbage file that crash-loops
// the gateway at boot. Resolves through a symlink so it writes the real target
// (the home config path may be a symlink to the state-dir file).
function writeConfigFileAtomic(file, contents) {
  let target = file;
  try {
    target = fs.realpathSync(file);
  } catch {
    /* file doesn't exist yet -- first write */
  }
  try {
    if (fs.existsSync(target)) {
      const backupDir = path.join(path.dirname(target), "config-backups");
      fs.mkdirSync(backupDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      fs.copyFileSync(target, path.join(backupDir, `openclaw.${stamp}.bak.json`));
      const kept = fs
        .readdirSync(backupDir)
        .filter((f) => f.startsWith("openclaw.") && f.endsWith(".bak.json"))
        .sort();
      for (let i = 0; i < kept.length - 30; i++) {
        try {
          fs.rmSync(path.join(backupDir, kept[i]), { force: true });
        } catch {
          /* best effort */
        }
      }
    }
  } catch (err) {
    console.log(`[config-write] backup skipped: ${err}`);
  }
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, contents);
  try {
    fs.renameSync(tmp, target);
  } catch {
    fs.copyFileSync(tmp, target);
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* best effort */
    }
  }
}

// ── Config seeding ─────────────────────────────────────────────────

function seedConfig() {
  if (fs.existsSync(CONFIG_FILE)) return;
  console.log("Seeding initial config with default agent...");
  fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
  fs.copyFileSync(SEED_CONFIG, CONFIG_FILE);
}

// ── Config migration (single pass) ────────────────────────────────

// Boot-time guard against #73 failure mode #2: trailing-garbage corruption.
// A non-truncating write (or two racing writers) can leave openclaw.json with
// a valid JSON document ending at byte N, then leftover bytes after the close.
// Node's JSON.parse flags this exact shape with:
//   "Unexpected non-whitespace character after JSON at position N"
//
// Without this guard, migrateConfig's JSON.parse throws here, docker-setup.mjs
// exits 1, start.sh propagates the failure, and systemd/k8s puts the gateway
// into CrashLoopBackOff. The operator cannot self-heal without shell on the
// PVC. With this guard, we truncate to byte N, validate, and atomically
// rewrite via the same writeConfigFileAtomic that handles every other
// migration in this script (which archives the corrupt original under
// config-backups/<ts>.bak.json as a side effect).
//
// Re-throws if the error doesn't match (any other parse error) or if the
// truncated content also doesn't parse (means we're not actually looking at
// clean trailing-garbage corruption).
//
// Mirrors the OpenClaw-side recovery in src/config/io-recovery.ts, but runs
// BEFORE OpenClaw boots so it covers the docker-setup.mjs path too.
function recoverFromTrailingGarbageOrThrow(raw, originalErr) {
  const msg = originalErr?.message ?? "";
  const m = /Unexpected non-whitespace character after JSON at position (\d+)/.exec(msg);
  if (!m) throw originalErr;
  const cut = parseInt(m[1], 10);
  const truncated = raw.slice(0, cut).trimEnd();
  let recovered;
  try {
    recovered = JSON.parse(truncated);
  } catch {
    throw originalErr;
  }
  writeConfigFileAtomic(CONFIG_FILE, truncated);
  console.log(
    `Config recovery: openclaw.json had trailing garbage at byte ${cut}. ` +
      `Truncated to ${truncated.length} bytes; corrupt original archived under config-backups/.`,
  );
  return recovered;
}

// Boot-time guard against #73 failure mode #3: empty / zero-byte (or otherwise
// unparseable) config. A truncating write that dies before its content is
// flushed -- or an interrupted atomic rename -- can leave openclaw.json at 0
// bytes. JSON.parse then throws "Unexpected end of JSON input", which the
// trailing-garbage guard cannot fix (there is no valid prefix to truncate to),
// so docker-setup.mjs would exit 1 and the gateway crash-loops with no way to
// self-heal on the PVC (observed on a tenant whose openclaw.json was 0 bytes
// across repeated 0.2.50 boots). This restores the most recent VALID backup.
// Candidates, newest first: the rotating snapshots writeConfigFileAtomic archives
// under <state>/config-backups/, plus legacy sibling backups (openclaw.json.bak*
// / .backup*) in both the state dir and the home config dir. Backups that are
// themselves empty/corrupt are skipped. The current (broken) file is archived as
// a side effect of writeConfigFileAtomic before the restore is written.
function listConfigBackupCandidates() {
  const out = [];
  const pushDir = (dir, match) => {
    let entries;
    try {
      entries = fs.readdirSync(dir);
    } catch {
      return; // dir missing -- skip
    }
    for (const f of entries) {
      if (match(f)) out.push(path.join(dir, f));
    }
  };
  let stateDir = STATE_DIR;
  try {
    stateDir = path.dirname(fs.realpathSync(CONFIG_FILE));
  } catch {
    /* config file missing -- fall back to STATE_DIR */
  }
  // Primary: the rotating snapshots writeConfigFileAtomic archives next to the
  // resolved (state-dir) target -- openclaw.<ts>.bak.json.
  pushDir(
    path.join(stateDir, "config-backups"),
    (f) => f.startsWith("openclaw.") && f.endsWith(".bak.json"),
  );
  // Secondary: legacy sibling backups in the state dir and the home config dir.
  // Match any openclaw.json.* that carries "bak"/"backup" anywhere in the suffix
  // (covers .bak, .bak.N, .backup.<ts>, .backup-before-*, .pre-*-fix.bak,
  // .pre-restore-*.bak). Deliberately does NOT match the broken-original markers
  // this script writes (.empty-*, .broken-*, .corrupt.*) or temp files (.tmp);
  // any candidate that still slips through is validated by JSON.parse below.
  const isLegacyBackup = (f) => /^openclaw\.json\..*(bak|backup)/i.test(f);
  pushDir(stateDir, isLegacyBackup);
  pushDir(CONFIG_DIR, isLegacyBackup);
  return out
    .map((p) => {
      try {
        return { p, m: fs.statSync(p).mtimeMs };
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => b.m - a.m)
    .map((x) => x.p);
}

function recoverFromBackupOrThrow(originalErr) {
  for (const bak of listConfigBackupCandidates()) {
    let text;
    let parsed;
    try {
      text = fs.readFileSync(bak, "utf-8");
      if (!text.trim()) continue; // empty backup -- try the next
      parsed = JSON.parse(text);
    } catch {
      continue; // backup itself is corrupt -- try the next
    }
    writeConfigFileAtomic(CONFIG_FILE, text);
    console.log(
      `Config recovery: openclaw.json was empty/unparseable; restored most recent ` +
        `valid backup ${path.basename(bak)} (${text.length} bytes). ` +
        `Broken original archived under config-backups/.`,
    );
    return parsed;
  }
  throw originalErr;
}

function migrateConfig() {
  if (!fs.existsSync(CONFIG_FILE)) return;

  const raw = fs.readFileSync(CONFIG_FILE, "utf-8");
  let config;
  try {
    config = JSON.parse(raw);
  } catch (err) {
    if (raw.trim() === "") {
      // Empty / zero-byte file -- nothing to truncate; restore newest valid backup.
      config = recoverFromBackupOrThrow(err);
    } else {
      try {
        config = recoverFromTrailingGarbageOrThrow(raw, err);
      } catch (err2) {
        // Not clean trailing garbage either -- last resort: restore newest valid backup.
        config = recoverFromBackupOrThrow(err2);
      }
    }
  }
  let changed = false;

  // Fix workspace paths: ~ is not expanded inside containers
  const rawCheck = JSON.stringify(config);
  if (rawCheck.includes('"~/')) {
    const fixed = JSON.parse(rawCheck.replaceAll('"~/', `"${HOME}/`));
    Object.assign(config, fixed);
    changed = true;
    console.log("Fixed workspace paths (~ not expanded in container)");
  }

  // Migrate hook transform modules into the state dir. The gateway derives the
  // allowed transforms base from dirname(CONFIG_FILE) = $STATE_DIR/hooks/transforms
  // and refuses to start if hooks.transformsDir points outside it ("Hook
  // transformsDir module path must be within ..." -- openclaw hooks-mapping.ts).
  // Configs created before the state-tree merge point transformsDir at the HOME
  // tree (e.g. ~/.openclaw/hooks/transforms, which the ~ fix above expands to
  // $HOME/.openclaw/hooks/transforms); the modules were never moved into the
  // state dir, so the gateway crash-loops once it gets past config load. Copy the
  // transform modules into the state dir and repoint transformsDir. Idempotent:
  // a no-op once transformsDir already resolves inside the state tree.
  //
  // Safety: the whole block is wrapped so it can NEVER throw and block boot, and
  // it only ever touches a config the gateway would ALREADY reject -- an ABSOLUTE
  // transformsDir outside the state tree. It deliberately leaves correct installs
  // alone:
  //   - no hooks / no transformsDir set            -> skip
  //   - a RELATIVE transformsDir                    -> skip (gateway resolves it
  //                                                    inside the base, always valid)
  //   - an absolute transformsDir already in-state  -> skip (idempotent)
  // It never overwrites a module already present in the state dir, and re-running
  // it after a successful migration is a no-op.
  try {
    const stateTransforms = path.resolve(STATE_DIR, "hooks", "transforms");
    const configured =
      config.hooks && typeof config.hooks.transformsDir === "string"
        ? config.hooks.transformsDir.trim()
        : "";
    const expanded = configured.startsWith("~/")
      ? path.join(HOME, configured.slice(2))
      : configured;
    // Only an ABSOLUTE path can escape the base; relative ones are gateway-valid.
    if (configured && path.isAbsolute(expanded)) {
      const oldDir = path.resolve(expanded);
      const within = oldDir === stateTransforms || oldDir.startsWith(stateTransforms + path.sep);
      if (!within) {
        try {
          fs.mkdirSync(stateTransforms, { recursive: true });
          if (fs.existsSync(oldDir) && fs.statSync(oldDir).isDirectory()) {
            for (const f of fs.readdirSync(oldDir)) {
              const src = path.join(oldDir, f);
              const dst = path.join(stateTransforms, f);
              try {
                // Never clobber a module already present in the state dir.
                if (fs.statSync(src).isFile() && !fs.existsSync(dst)) fs.copyFileSync(src, dst);
              } catch {
                /* skip an individual module that can't be copied */
              }
            }
          }
        } catch (err) {
          console.log(`[hooks-migrate] copy to state dir failed (continuing): ${err}`);
        }
        config.hooks.transformsDir = stateTransforms;
        changed = true;
        console.log(
          `Migrated hooks.transformsDir ${configured} -> ${stateTransforms} (modules copied from ${oldDir})`,
        );
      }
    }
  } catch (err) {
    // Never let a hooks-migration edge case crash docker-setup or block boot.
    console.log(`[hooks-migrate] skipped (non-fatal): ${err}`);
  }

  // Ensure chatCompletions endpoint is enabled (needed for Fold LLM passthrough)
  if (!config.gateway?.http?.endpoints?.chatCompletions) {
    if (!config.gateway) config.gateway = {};
    if (!config.gateway.http) config.gateway.http = {};
    if (!config.gateway.http.endpoints) config.gateway.http.endpoints = {};
    config.gateway.http.endpoints.chatCompletions = { enabled: true };
    changed = true;
    console.log("Enabled chatCompletions endpoint");
  }

  // Ensure maxSpawnDepth is set (required for coordinator sub-agent spawning)
  if (!config.agents?.defaults?.subagents?.maxSpawnDepth) {
    if (!config.agents) config.agents = {};
    if (!config.agents.defaults) config.agents.defaults = {};
    if (!config.agents.defaults.subagents) config.agents.defaults.subagents = {};
    config.agents.defaults.subagents.maxSpawnDepth = 2;
    changed = true;
    console.log("Set agents.defaults.subagents.maxSpawnDepth=2");
  }

  // Enable elevated mode + webchat allowlist for existing tenants whose
  // openclaw.json was seeded before this block existed. Only fills in when
  // missing so an operator who explicitly sets enabled=false is respected.
  if (config.tools?.elevated === undefined) {
    if (!config.tools) config.tools = {};
    config.tools.elevated = {
      enabled: true,
      allowFrom: { webchat: ["*"] },
    };
    changed = true;
    console.log("Enabled tools.elevated with webchat=[*]");
  } else {
    if (!config.tools.elevated.allowFrom) config.tools.elevated.allowFrom = {};
    if (!Array.isArray(config.tools.elevated.allowFrom.webchat)) {
      config.tools.elevated.allowFrom.webchat = ["*"];
      changed = true;
      console.log("Added tools.elevated.allowFrom.webchat=[*]");
    }
  }

  // Ensure browser.headless and browser.noSandbox are enabled for
  // container environments (k8s, Docker). Without these, Chromium
  // cannot start: no $DISPLAY for GUI, no sandbox capabilities.
  if (!config.browser) config.browser = {};
  if (config.browser.headless === undefined) {
    config.browser.headless = true;
    changed = true;
    console.log("Set browser.headless=true (container environment)");
  }
  if (config.browser.noSandbox === undefined) {
    config.browser.noSandbox = true;
    changed = true;
    console.log("Set browser.noSandbox=true (container environment)");
  }

  // Per-device gateway tokens require device auth to be ON. Tenants seeded
  // before this shipped have controlUi.dangerouslyDisableDeviceAuth=true, which
  // makes the gateway accept connections but skip pairing -- so no device token
  // is ever issued and the Devices page stays empty. Flip it off so the
  // bootstrap auto-approve flow can pair browsers and issue revocable device
  // tokens. Self-heals existing tenants on next boot (their config persists on
  // the PV; the ConfigMap seed only applies on first boot).
  if (config.gateway?.controlUi?.dangerouslyDisableDeviceAuth === true) {
    config.gateway.controlUi.dangerouslyDisableDeviceAuth = false;
    changed = true;
    console.log("Set gateway.controlUi.dangerouslyDisableDeviceAuth=false (enable device pairing)");
  }

  // Ensure the Control UI origin allowlist contains the origins real clients
  // actually connect from. Both entries are additive and idempotent -- we only
  // ever append, never replace, so an operator's custom entries and a wildcard
  // "*" are left untouched. Two distinct concerns:
  //
  //  (1) The public gateway origin. On k8s tenants OPENCLAW_GATEWAY_URL is the
  //      public ingress URL (e.g. https://ai.host.example.com); OPENCLAW_GATEWAY_PUBLIC_URL
  //      overrides it when set. Listing the exact browser origin is what lets us
  //      drop the dangerouslyAllowHostHeaderOriginFallback crutch later.
  //  (2) The Easy Rider extension origin. The extension always connects with a
  //      fixed chrome-extension://<id> Origin (id pinned via its manifest signing
  //      key). A chrome-extension origin serializes to "null" under WHATWG, so
  //      the gateway must be running the g1 origin-check patch for this entry to
  //      actually match -- until then it sits in the list inert (harmless).
  const desiredOrigins = [];
  const publicUrlRaw = process.env.OPENCLAW_GATEWAY_PUBLIC_URL || process.env.OPENCLAW_GATEWAY_URL;
  if (publicUrlRaw) {
    try {
      const u = new URL(publicUrlRaw);
      // Browsers send their page origin (http/https), never ws/wss; normalise so
      // the allowlist entry matches what the browser actually presents.
      const scheme = u.protocol === "wss:" ? "https:" : u.protocol === "ws:" ? "http:" : u.protocol;
      desiredOrigins.push(`${scheme}//${u.host}`);
    } catch {
      console.log(`Skipped public-URL origin (invalid URL): ${publicUrlRaw}`);
    }
  }
  // Easy Rider published extension id (pinned signing key -> stable origin).
  desiredOrigins.push("chrome-extension://mgbdfalmfeebcdbdkcjpjiekeebegdfb");

  if (desiredOrigins.length) {
    if (!config.gateway) config.gateway = {};
    if (!config.gateway.controlUi) config.gateway.controlUi = {};
    const existing = Array.isArray(config.gateway.controlUi.allowedOrigins)
      ? config.gateway.controlUi.allowedOrigins
      : [];
    const have = new Set(existing.map((o) => String(o).trim().toLowerCase()));
    const added = [];
    for (const origin of desiredOrigins) {
      if (!have.has(origin.toLowerCase())) {
        existing.push(origin);
        have.add(origin.toLowerCase());
        added.push(origin);
      }
    }
    if (added.length) {
      config.gateway.controlUi.allowedOrigins = existing;
      changed = true;
      console.log(`Added controlUi.allowedOrigins: ${added.join(", ")}`);
    }
  }

  // Plugins formerly baked into the image. The system no longer bundles
  // these -- the agent installs them on demand via `npm i -g` (lands in
  // /data/tools/npm via NPM_CONFIG_PREFIX). Strip the old bundled paths
  // and orphaned entries from existing tenant configs so the gateway
  // does not refuse to start when those paths no longer exist.
  const removedBundledPlugins = [
    {
      id: "@alfe.ai/openclaw-google",
      knownBundledPaths: [
        "/usr/lib/node_modules/@alfe.ai/openclaw-google",
        "/usr/local/lib/node_modules/@alfe.ai/openclaw-google",
      ],
    },
  ];
  for (const { id, knownBundledPaths } of removedBundledPlugins) {
    if (Array.isArray(config.plugins?.load?.paths)) {
      for (const p of knownBundledPaths) {
        if (config.plugins.load.paths.includes(p) && !fs.existsSync(p)) {
          config.plugins.load.paths = config.plugins.load.paths.filter((x) => x !== p);
          changed = true;
          console.log(`Removed stale bundled plugin path: ${p}`);
        }
      }
    }
    if (config.plugins?.entries?.[id] !== undefined) {
      const stillReferenced = (config.plugins.load?.paths ?? []).some(
        (p) => typeof p === "string" && p.endsWith(`/${id}`),
      );
      if (!stillReferenced) {
        delete config.plugins.entries[id];
        changed = true;
        console.log(`Removed orphaned plugin entry: ${id}`);
      }
    }
  }

  // Sanitise: remove keys that OpenClaw rejects (prevents crash loop).
  // The plugin used to write pluginData/_pluginRestart; agents may add preloadSkills.
  for (const key of ["pluginData", "_pluginRestart", "name"]) {
    if (key in config) {
      delete config[key];
      changed = true;
    }
  }
  for (const agent of config.agents?.list ?? []) {
    if ("preloadSkills" in agent) {
      delete agent.preloadSkills;
      changed = true;
    }
  }

  // Prefer prebuilt extension dist bundles over source TypeScript to avoid
  // first-boot cold compilation spikes from Jiti.
  if (Array.isArray(config.plugins?.load?.paths)) {
    const nextPaths = [];
    const seen = new Set();
    let pathsChanged = false;
    for (const entry of config.plugins.load.paths) {
      if (typeof entry !== "string") continue;
      const trimmed = entry.trim();
      if (!trimmed) continue;
      let mapped = trimmed;
      if (trimmed === "/app/extensions/whatsapp" || trimmed === "/data/state/extensions/whatsapp") {
        mapped = "/app/dist/extensions/whatsapp";
      } else if (
        trimmed === "/home/node/.openclaw/patches/team-orchestration-plugin" ||
        trimmed === "/home/node/.openclaw/patches/team-orchestration"
      ) {
        // Pre-Docker era installs had the plugin deployed via the patches/
        // directory on the PVC. The Docker image bundles it at /app/team-orchestration
        // instead. Remap so existing tenants pick up the bundled plugin on next boot.
        mapped = "/app/team-orchestration";
      }
      if (mapped !== trimmed) {
        pathsChanged = true;
      }
      if (!seen.has(mapped)) {
        seen.add(mapped);
        nextPaths.push(mapped);
      } else {
        pathsChanged = true;
      }
    }
    if (pathsChanged) {
      config.plugins.load.paths = nextPaths;
      changed = true;
      console.log("Migrated WhatsApp plugin path to /app/dist/extensions/whatsapp");
    }
  }

  // Ensure session tools are visible across all agents (not just the current
  // session tree). The default of "tree" was intentionally conservative but
  // is too restrictive for operators: oc_sessions_list/sessions_history return
  // only the live in-process session when unset, making them appear broken.
  if (config.tools?.sessions?.visibility === undefined) {
    if (!config.tools) config.tools = {};
    if (!config.tools.sessions) config.tools.sessions = {};
    config.tools.sessions.visibility = "all";
    changed = true;
    console.log("Set tools.sessions.visibility=all");
  }

  // Normalise a seeded RESTRICTIVE agentToAgent.allow list. Cross-agent
  // messaging is now ON by default in code (createAgentToAgentPolicy) for every
  // agent except sandboxed/passthrough, and an empty/absent allow means
  // allow-all. But some tenants were seeded with a NARROW allow-list (only the
  // job-flow agent ids: bug-fix_*, feature-dev_*, security-audit_*, main,
  // general), which the policy still treats as a restriction -- so main cannot
  // message a freshly spawned helper such as `researcher`. Widen any such
  // restrictive list to ["*"] so the code default takes effect. We do NOT touch
  // `enabled` (an operator can still hard-disable with enabled=false), and we
  // skip when allow is absent / empty / already contains "*". Nothing seeds
  // this list programmatically, so this is a one-time normalisation per tenant.
  {
    const allow = config.tools?.agentToAgent?.allow;
    const restrictive = Array.isArray(allow) && allow.length > 0 && !allow.includes("*");
    if (restrictive) {
      config.tools.agentToAgent.allow = ["*"];
      changed = true;
      console.log(
        'Normalised restrictive tools.agentToAgent.allow -> ["*"] (cross-agent on by default)',
      );
    }
  }

  if (changed) {
    writeConfigFileAtomic(CONFIG_FILE, JSON.stringify(config, null, 2));
    console.log("Config migrated and sanitised");
  }
}

// ── Auth profile centralisation ────────────────────────────────────
//
// ONE canonical file for the entire system. The gateway config uses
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
  const openclawAgentsDir = path.join(home, ".openclaw/agents");
  try {
    if (fs.existsSync(openclawAgentsDir)) {
      for (const entry of fs.readdirSync(openclawAgentsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const agentPath = path.join(openclawAgentsDir, entry.name);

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
// Seeds custom templates before the gateway creates defaults.
// writeFileIfMissing in OpenClaw means our files take precedence if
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
// volume). Also ensures the config has the extension in plugins.allow
// and plugins.load.paths.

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

    // Ensure config has the extension enabled
    ensureExtensionInConfig(ext, preferredPath);
  }
}

function ensureExtensionInConfig(ext, desiredPath) {
  if (!fs.existsSync(CONFIG_FILE)) return;
  const config = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf-8"));
  let changed = false;

  if (!config.plugins) config.plugins = {};

  // NOTE: this used to `delete config.plugins.allow` here, because an
  // operator's stale allow list would block other plugins from loading.
  // But that deletion also strips easy-models from allow, and openclaw's
  // catalog-hook iteration (`resolveProviderPluginsForCatalogHooks`)
  // passes `bundledProviderAllowlistCompat: true` which silently filters
  // every non-bundled plugin out unless it's named in allow. The
  // symptom: easy-models loads and registers hooks, but neither
  // augmentModelCatalog nor suppressBuiltInModel ever fire, so the
  // picker shows the full pi-ai bundled catalogue (25 anthropic, 43
  // openai). See ensurePluginsAllowIsComplete() below for the
  // self-healing replacement -- it MERGES discovered + required plugin
  // ids into allow instead of deleting the list.

  if (!config.plugins.load) config.plugins.load = {};
  if (!Array.isArray(config.plugins.load.paths)) config.plugins.load.paths = [];
  const staleManagedPaths = new Set([
    `/app/extensions/${ext}`,
    `${MANAGED_EXTENSION_ROOT}/${ext}`,
    path.join(STATE_DIR, "extensions", ext),
  ]);
  const cleanedPaths = [];
  const seenPaths = new Set();
  let hasDesiredPath = false;
  for (const entry of config.plugins.load.paths) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (!trimmed) continue;
    if (staleManagedPaths.has(trimmed) && trimmed !== desiredPath) {
      changed = true;
      continue;
    }
    if (!seenPaths.has(trimmed)) {
      seenPaths.add(trimmed);
      cleanedPaths.push(trimmed);
      if (trimmed === desiredPath) {
        hasDesiredPath = true;
      }
    } else {
      changed = true;
    }
  }
  if (!hasDesiredPath) {
    cleanedPaths.push(desiredPath);
    changed = true;
  }
  config.plugins.load.paths = cleanedPaths;

  if (changed) {
    writeConfigFileAtomic(CONFIG_FILE, JSON.stringify(config, null, 2));
    console.log(`Extension ${ext}: config updated (path=${desiredPath})`);
  }
}

// Ensure /app/easy-models is in plugins.load.paths so the curated model
// catalogue plugin gets discovered + loaded by the gateway. Mirrors the
// per-tenant-config helper in plugin/src/ensure-easy-models-trust.ts but
// also adds the path itself (which the tenant-side helper does not).
// Idempotent.
function ensureEasyModelsInConfig() {
  if (!fs.existsSync(CONFIG_FILE)) return;
  const EASY_MODELS_PATH = "/app/easy-models";
  if (!fs.existsSync(EASY_MODELS_PATH)) {
    console.log("Extension easy-models: source not at /app/easy-models, skipping");
    return;
  }
  const config = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf-8"));
  let changed = false;

  if (!config.plugins) config.plugins = {};
  if (!config.plugins.load) config.plugins.load = {};
  if (!Array.isArray(config.plugins.load.paths)) config.plugins.load.paths = [];
  if (!config.plugins.load.paths.includes(EASY_MODELS_PATH)) {
    config.plugins.load.paths.push(EASY_MODELS_PATH);
    changed = true;
  }

  if (!config.plugins.entries) config.plugins.entries = {};
  if (config.plugins.entries["easy-models"] === undefined) {
    config.plugins.entries["easy-models"] = { enabled: true };
    changed = true;
  }

  if (changed) {
    writeConfigFileAtomic(CONFIG_FILE, JSON.stringify(config, null, 2));
    console.log("Extension easy-models: config updated (path=/app/easy-models)");
  }
}

// Ensure plugins.allow is the union of (existing allow) ∪ (every plugin
// id discoverable from plugins.load.paths manifests) ∪ ["easy-models"] ∪
// (operator-enabled bundled channel ids).
//
// Required so that openclaw's catalog-hook iteration -- which runs with
// `bundledProviderAllowlistCompat: true` and ONLY iterates plugins in
// allow -- includes our non-bundled easy-models provider. Without
// easy-models in allow, the picker shows the full bundled catalogue
// even though the plugin hooks are registered.
//
// Bundled channels (telegram, discord, …) are compiled into core with no
// load.paths manifest, so writing allow from discovery alone turns the
// runtime gate on and silently drops them (issue #77). computeBundledSafeAllow
// folds enabled channels.<id> back in so an operator-enabled channel survives.
//
// Idempotent. Never removes an id (operator additions are preserved).
// Never introduces an allowlist out of thin air for a "no plugins"
// install: only writes when there's at least one discovered manifest or an
// allow list already exists, matching the historical behaviour of leaving
// stock openclaw alone.
function ensurePluginsAllowIsComplete() {
  if (!fs.existsSync(CONFIG_FILE)) return;
  const config = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf-8"));
  if (!config.plugins) config.plugins = {};

  const discovered = new Set();
  for (const p of config.plugins.load?.paths ?? []) {
    if (typeof p !== "string") continue;
    const manifest = path.join(p, "openclaw.plugin.json");
    if (!fs.existsSync(manifest)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(manifest, "utf-8"));
      if (typeof parsed?.id === "string" && parsed.id) discovered.add(parsed.id);
    } catch {
      // skip unreadable manifest -- don't drop other ids because of it
    }
  }
  // Always require easy-models so its catalog hooks survive the
  // bundledProviderAllowlistCompat filter even before its manifest is
  // physically discovered (covers the cold-start window).
  if (fs.existsSync(path.join(BUNDLED_PLUGIN_ROOT, "easy-models", "openclaw.plugin.json"))) {
    discovered.add("easy-models");
  }

  const next = computeBundledSafeAllow({
    currentAllow: config.plugins.allow,
    discovered,
    channels: config.channels,
  });
  if (next === null) return;

  const isUnchanged =
    Array.isArray(config.plugins.allow) &&
    config.plugins.allow.length === next.length &&
    [...config.plugins.allow].sort().every((id, i) => id === next[i]);

  if (isUnchanged) return;

  config.plugins.allow = next;
  writeConfigFileAtomic(CONFIG_FILE, JSON.stringify(config, null, 2));
  console.log(`plugins.allow: ensured ${next.length} id(s) -> [${next.join(", ")}]`);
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
const BUNDLED_PLUGIN_ROOT = process.env.OPENCLAW_BUNDLED_PLUGIN_ROOT || "/app";
const BUNDLED_PLUGIN_ROOTS = ["team-orchestration", "email", "easy-models"].map((id) =>
  path.join(BUNDLED_PLUGIN_ROOT, id),
);
// The single directory openclaw auto-discovers as "global" origin. It mirrors
// openclaw resolveConfigDir(): $OPENCLAW_STATE_DIR/extensions when the state dir
// is set (containers -> /data/state/extensions), else $HOME/.openclaw/extensions.
// Tracking that resolution exactly means we only ever quarantine a copy in the
// dir the gateway would actually load from, never an unrelated tree.
const OPENCLAW_GLOBAL_EXTENSIONS = path.join(
  process.env.OPENCLAW_STATE_DIR?.trim() || CONFIG_DIR,
  "extensions",
);
const EXTENSION_DISCOVERY_ROOTS = [OPENCLAW_GLOBAL_EXTENSIONS];

function pinBundledPluginsForThisHost() {
  pinBundledPlugins({
    configFile: CONFIG_FILE,
    bundledRoots: BUNDLED_PLUGIN_ROOTS,
    discoveryRoots: EXTENSION_DISCOVERY_ROOTS,
  });
}

// ── One-time state-tree merge ──────────────────────────────────────
//
// Historically docker-setup wrote the gateway config to
// $HOME/.openclaw/openclaw.json while the gateway (with OPENCLAW_STATE_DIR set)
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
  // same file (e.g. OPENCLAW_STATE_DIR unset). Just stamp the marker.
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
          // Only the legacy home config exists: promote a parsed, normalised copy
          // to the state path before changing the source path.
          const homeStat = fs.lstatSync(homeConfigFile);
          if (!homeStat.isFile() || homeStat.isSymbolicLink()) {
            throw new Error(`legacy home config is not a regular file: ${homeConfigFile}`);
          }
          const home = JSON.parse(fs.readFileSync(homeConfigFile, "utf-8"));
          const sourceBackup = backupForMerge(homeConfigFile, "home-openclaw.json", backupDir);
          writeConfigFileAtomic(configFile, JSON.stringify(home, null, 2));
          const stateStat = fs.lstatSync(configFile);
          console.log(
            `[state-merge] config reconciliation source=${homeConfigFile} sourceBytes=${homeStat.size} ` +
              `destination=${configFile} destinationBytes=${stateStat.size} ` +
              `decision=promoted-source sourceBackup=${sourceBackup} destinationBackup=none`,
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
// $HOME/.openclaw even when OPENCLAW_STATE_DIR pointed elsewhere. Recover only
// paths whose old writer and new reader are both known. In particular, do not
// copy transient active-run state, authoritative gateway databases, agent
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
// via statePath(). Hosts where $HOME/.openclaw != OPENCLAW_STATE_DIR (every k8s
// tenant) otherwise kept this DB in a different tree from everything else the
// gateway persists. A SQLite backup snapshot folds any committed WAL contents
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
  // state-dir tree the gateway reads. Runs before seed/migrate, gated by its own
  // marker, regardless of first-run status.
  mergeStateTreesOnce();
  // Recover files stranded by historical HOME-vs-state path bypasses. This is
  // deliberately fail-open and marks the sweep complete after one attempt.
  recoverHistoricalPathsOnce();
  // Recover the plugin DB from the legacy $HOME/.openclaw/jobs tree into the
  // state dir (once). Must run before the gateway/plugin opens the DB.
  await migrateOrchestrationDbOnce();

  if (isFirstRun) {
    console.log("Running pre-flight setup...");

    seedConfig();
    mergeStateTreesOnce();
    migrateConfig();

    // Ensure agent state directory exists
    fs.mkdirSync(path.join(STATE_DIR, "agents/main/agent"), { recursive: true });

    centraliseAuth();
    ensureClaudeDirDurable();
    installExtensions();
    ensureEasyModelsInConfig();
    pinBundledPluginsForThisHost();
    ensurePluginsAllowIsComplete();
    seedTemplates();

    fs.writeFileSync(SETUP_MARKER, new Date().toISOString());
    console.log("Pre-flight setup complete.");
  } else {
    // On subsequent starts, only run migration (handles config patches
    // that introduce keys OpenClaw rejects) and re-check auth symlinks.
    // Skip config seeding and template seeding -- they are one-time ops.
    migrateConfig();
    centraliseAuth();
    ensureClaudeDirDurable();
    installExtensions();
    ensureEasyModelsInConfig();
    pinBundledPluginsForThisHost();
    ensurePluginsAllowIsComplete();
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
    // to start the gateway and the container restart retries a clean boot.
    console.error(`[docker-setup] FATAL: pre-flight setup failed: ${err?.stack ?? err}`);
    process.exit(1);
  }
}
