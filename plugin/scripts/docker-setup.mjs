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
 */

import * as fs from "fs";
import * as path from "path";

const HOME = process.env.HOME || "/home/node";
const CONFIG_DIR = path.join(HOME, ".openclaw");
const CONFIG_FILE = path.join(CONFIG_DIR, "openclaw.json");
const SEED_CONFIG = "/app/deploy/openclaw.json";
const TEMPLATES_DIR = "/app/deploy/templates";
const WORKSPACE_DIR = path.join(HOME, ".openclaw/workspaces/main");
const STATE_DIR = process.env.OPENCLAW_STATE_DIR || "/data/state";

// ── Config seeding ─────────────────────────────────────────────────

function seedConfig() {
  if (fs.existsSync(CONFIG_FILE)) return;
  console.log("Seeding initial config with default agent...");
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.copyFileSync(SEED_CONFIG, CONFIG_FILE);
}

// ── Config migration (single pass) ────────────────────────────────

function migrateConfig() {
  if (!fs.existsSync(CONFIG_FILE)) return;

  const raw = fs.readFileSync(CONFIG_FILE, "utf-8");
  const config = JSON.parse(raw);
  let changed = false;

  // Fix workspace paths: ~ is not expanded inside containers
  const rawCheck = JSON.stringify(config);
  if (rawCheck.includes('"~/')) {
    const fixed = JSON.parse(rawCheck.replaceAll('"~/', `"${HOME}/`));
    Object.assign(config, fixed);
    changed = true;
    console.log("Fixed workspace paths (~ not expanded in container)");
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

  // Register globally-installed npm plugins for existing tenants. The image
  // bakes the package into /usr/local/lib/node_modules (default npm prefix
  // on the node:24-bookworm base image); the load path + entry must be
  // present in the runtime config for the gateway to load it.
  //
  // Self-healing: also clears any earlier wrong path baked into the
  // tenant's openclaw.json. An earlier rollout used /usr/lib/node_modules
  // by mistake; that path does not exist in the image and OpenClaw
  // refuses to start when plugins.load.paths references a missing dir.
  const npmPlugins = [
    {
      id: "@alfe.ai/openclaw-google",
      path: "/usr/local/lib/node_modules/@alfe.ai/openclaw-google",
      stalePaths: ["/usr/lib/node_modules/@alfe.ai/openclaw-google"],
    },
  ];
  for (const { id, path: pluginPath, stalePaths = [] } of npmPlugins) {
    if (!config.plugins) config.plugins = {};
    if (!config.plugins.load) config.plugins.load = {};
    if (!Array.isArray(config.plugins.load.paths)) config.plugins.load.paths = [];
    if (!config.plugins.entries) config.plugins.entries = {};

    // Strip any known-stale paths regardless of disk state.
    for (const stale of stalePaths) {
      if (config.plugins.load.paths.includes(stale)) {
        config.plugins.load.paths = config.plugins.load.paths.filter((p) => p !== stale);
        changed = true;
        console.log(`Removed stale plugin path: ${stale}`);
      }
    }

    const pathExists = fs.existsSync(pluginPath);
    const inPaths = config.plugins.load.paths.includes(pluginPath);

    if (pathExists && !inPaths) {
      config.plugins.load.paths.push(pluginPath);
      changed = true;
      console.log(`Registered plugin path: ${pluginPath}`);
    } else if (!pathExists && inPaths) {
      config.plugins.load.paths = config.plugins.load.paths.filter((p) => p !== pluginPath);
      changed = true;
      console.log(`Removed stale plugin path: ${pluginPath}`);
    }

    if (pathExists) {
      if (config.plugins.entries[id] === undefined) {
        config.plugins.entries[id] = { enabled: true };
        changed = true;
        console.log(`Enabled plugin entry: ${id}`);
      }
    } else if (config.plugins.entries[id] !== undefined) {
      // Entry without a load path produces a non-fatal warning but is
      // misleading. Drop it when the package is not installed.
      delete config.plugins.entries[id];
      changed = true;
      console.log(`Removed stale plugin entry: ${id}`);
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

  if (changed) {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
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

function centraliseAuth() {
  const canonicalDir = path.join(HOME, ".openclaw/agents/default/agent");
  const canonical = path.join(canonicalDir, "auth-profiles.json");
  fs.mkdirSync(canonicalDir, { recursive: true });

  // Seed canonical file if missing (merge from /data/state/main if it exists)
  if (!fs.existsSync(canonical) || isSymlink(canonical)) {
    const dataMain = path.join(STATE_DIR, "agents/main/agent/auth-profiles.json");
    if (fs.existsSync(dataMain) && !isSymlink(dataMain)) {
      console.log("Seeding canonical auth from /data/state/main");
      fs.copyFileSync(dataMain, canonical);
    } else {
      fs.writeFileSync(canonical, '{"version":1,"profiles":{}}');
    }
  }

  const canonicalReal = fs.realpathSync(canonical);

  // Link /data/state/agents/*/agent/auth-profiles.json
  const stateAgentsDir = path.join(STATE_DIR, "agents");
  if (fs.existsSync(stateAgentsDir)) {
    for (const entry of fs.readdirSync(stateAgentsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const target = path.join(stateAgentsDir, entry.name, "agent/auth-profiles.json");
      linkAuth(target, canonical, canonicalReal);
    }
  }

  // Link ~/.openclaw/agents/*/auth-profiles.json and ~/.openclaw/agents/*/agent/auth-profiles.json
  const openclawAgentsDir = path.join(HOME, ".openclaw/agents");
  if (fs.existsSync(openclawAgentsDir)) {
    for (const entry of fs.readdirSync(openclawAgentsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const agentPath = path.join(openclawAgentsDir, entry.name);

      // Top-level auth-profiles.json
      linkAuth(path.join(agentPath, "auth-profiles.json"), canonical, canonicalReal);

      // agent/ subdir (skip the canonical file itself)
      const sub = path.join(agentPath, "agent/auth-profiles.json");
      if (fs.existsSync(path.join(agentPath, "agent"))) {
        try {
          const subReal = fs.realpathSync(sub);
          if (subReal === canonicalReal) continue;
        } catch { /* file doesn't exist yet */ }
        linkAuth(sub, canonical, canonicalReal);
      }
    }
  }

  console.log(`Auth centralised: all agents -> ${canonical}`);
}

function isSymlink(p) {
  try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; }
}

function linkAuth(target, canonical, canonicalReal) {
  // Already a correct symlink?
  if (isSymlink(target)) {
    try {
      if (fs.realpathSync(target) === canonicalReal) return;
    } catch { /* broken symlink */ }
    fs.unlinkSync(target);
  } else if (fs.existsSync(target)) {
    fs.unlinkSync(target);
  }

  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.symlinkSync(canonical, target);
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
    onboardingDone = state.includes('"onboardingCompletedAt"');
  } catch { /* no state file yet */ }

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

  // Remove plugins.allow if it exists -- it blocks non-listed plugins
  // (e.g. team-orchestration) and built-in extensions auto-discover
  // without needing an allowlist.
  if (Array.isArray(config.plugins.allow)) {
    delete config.plugins.allow;
    changed = true;
  }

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
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
    console.log(`Extension ${ext}: config updated (path=${desiredPath})`);
  }
}

// ── Main ───────────────────────────────────────────────────────────

const SETUP_MARKER = path.join(STATE_DIR, ".setup-done");
const isFirstRun = !fs.existsSync(SETUP_MARKER);

if (isFirstRun) {
  console.log("Running pre-flight setup...");

  seedConfig();
  migrateConfig();

  // Ensure agent state directory exists
  fs.mkdirSync(path.join(STATE_DIR, "agents/main/agent"), { recursive: true });

  centraliseAuth();
  installExtensions();
  seedTemplates();

  fs.writeFileSync(SETUP_MARKER, new Date().toISOString());
  console.log("Pre-flight setup complete.");
} else {
  // On subsequent starts, only run migration (handles config patches
  // that introduce keys OpenClaw rejects) and re-check auth symlinks.
  // Skip config seeding and template seeding -- they are one-time ops.
  migrateConfig();
  centraliseAuth();
  installExtensions();
  console.log("Pre-flight setup (fast path).");
}
