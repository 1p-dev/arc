import fs from "node:fs";
import path from "node:path";
import { PLAYER_ONE_GATEWAY_LISTEN_URL_ENV, readPlayerOneEnv } from "../canon/env-names.js";
import { isWithin } from "../canon/paths.js";
import { resolvePluginManifestPathIn } from "../canon/plugin-manifest-filename.js";
import { SIDEKICK_EXTENSION_ORIGINS } from "../infra/sidekick-extension-ids.js";
import { ALWAYS_ALLOWED_BUNDLED_EXTENSION_IDS } from "../plugins/config-state.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { readConfigFileSnapshotForWrite, writeConfigFile } from "./io.js";
import { resolveStateDir } from "./paths.js";
import { isConfigWriteConflictError } from "./write-transaction.js";

type MutableConfig = Record<string, any>;

// Plugins the image owns at `<bundledRoot>/<id>` and loads through
// `plugins.load.paths`. Empty since THE FLIP (plugin-migration chunk 23):
// team-orchestration's registrations are the runtime's own, and its content
// dir carries no manifest any more. The email channel and player-one-models were
// never here either -- both are bundled runtime extensions, discovered from
// the image's dist tree with origin `bundled` and never through a load path.
const IMAGE_OWNED_PLUGIN_IDS = [] as const;

// Plugin ids retired OUTRIGHT (no successor root anywhere): every load path
// naming the old `<bundledRoot>/<id>` root, a discovery-root alias, a patch
// alias, or ANY copy carrying the manifest id is dropped per boot, and the
// stale entries/installs records go with them. Unconditional -- unlike the
// bundled-extension list below there is no dist-tree presence to gate on;
// this build itself is the proof of retirement. The loader's own
// RETIRED_PLUGIN_IDS refusal backstops configs this scrub never sees
// (bare metal, explicit PLAYER_ONE_CONFIG_PATH layouts).
const RETIRED_PLUGIN_IDS = ["team-orchestration"] as const;
// Bundled runtime extensions whose OLD `<bundledRoot>/<id>` load-path root is
// retired: when the image carries the extension under `dist/extensions/<id>`
// and no longer carries the old root, every load path naming that root (or an
// alias of it, or another copy with its manifest id) is dropped per boot, the
// entries record is seeded and the id joins the allowlist. Pinned per id --
// whatsapp is deliberately NOT here, because its dist-tree root IS a canonical
// load path. team-orchestration retired to RETIRED_PLUGIN_IDS above -- it has no dist-tree successor to gate on.
const RETIRED_ROOT_BUNDLED_EXTENSION_IDS = ["email", "player-one-models"] as const;
// The extensions themselves are named in one place, infra/sidekick-extension-ids.ts.
const SIDEKICK_ORIGIN = SIDEKICK_EXTENSION_ORIGINS[0];

export interface ContainerConfigReconcileResult {
  changed: boolean;
  changes: string[];
  reason?: "not-container" | "missing-config" | "conflict" | "write-failed";
}

function manifestId(pluginRoot: string): string | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(resolvePluginManifestPathIn(pluginRoot), "utf8")) as { id?: unknown };
    return typeof parsed.id === "string" && parsed.id.trim() ? parsed.id.trim() : undefined;
  } catch {
    return undefined;
  }
}

function expandContainerHome(value: unknown, home: string): unknown {
  if (typeof value === "string") {
    return value.startsWith("~/") ? path.join(home, value.slice(2)) : value;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => expandContainerHome(entry, home));
  }
  if (value && typeof value === "object") {
    for (const [key, entry] of Object.entries(value)) {
      (value as MutableConfig)[key] = expandContainerHome(entry, home);
    }
  }
  return value;
}

function ensureObject(parent: MutableConfig, key: string): MutableConfig {
  const current = parent[key];
  if (!current || typeof current !== "object" || Array.isArray(current)) {
    const created: MutableConfig = {};
    parent[key] = created;
    return created;
  }
  return current as MutableConfig;
}

function copyHookTransformsMissingOnly(params: {
  configured: string;
  home: string;
  stateDir: string;
  env: NodeJS.ProcessEnv;
}): string | undefined {
  const expanded = params.configured.startsWith("~/")
    ? path.join(params.home, params.configured.slice(2))
    : params.configured;
  if (!path.isAbsolute(expanded)) {
    return undefined;
  }
  const sourceDir = path.resolve(expanded);
  const targetDir = path.resolve(params.stateDir, "hooks", "transforms");
  // Spelling-aware: the target is derived from the state dir and the source is
  // PERSISTED. Raw, a tree wearing both names reads as two trees, so every
  // boot re-walks the source (which IS the target through the alias link),
  // copies each file onto itself and re-logs "moved hooks.transformsDir into
  // the state tree" for ever.
  if (isWithin(targetDir, sourceDir, { env: params.env, homedir: () => params.home })) {
    return undefined;
  }

  try {
    fs.mkdirSync(targetDir, { recursive: true });
    for (const name of fs.readdirSync(sourceDir)) {
      const source = path.join(sourceDir, name);
      const target = path.join(targetDir, name);
      try {
        if (!fs.statSync(source).isFile()) {
          continue;
        }
        fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
          // One unavailable transform must not make an otherwise valid config
          // unbootable. The old source remains intact for the next boot retry.
          continue;
        }
      }
    }
  } catch {
    // The config is still repointed to the state-owned directory. The runtime's
    // own hook validation will surface a genuinely missing referenced module.
  }
  return targetDir;
}

function appendUnique(values: string[], value: string): boolean {
  if (values.includes(value)) {
    return false;
  }
  values.push(value);
  return true;
}

/**
 * THE DIRECTORY RENAME (2026-09-02), deploy 93's second finding.
 *
 * The freeze commit renamed the source directory `player-one/` to `runtime/`,
 * and a bare-metal host that loads a plugin out of its own checkout carries
 * that path in `plugins.load.paths`. mai's config named
 * `<checkout>/player-one/extensions/voice-call`, which stopped existing the
 * moment the husk was removed: discovery reports a missing load path at level
 * error, validation turns it into a config issue at `plugins.load.paths`, and
 * every boot from then on prints "Invalid config ... plugin path not found".
 *
 * This is a RENAME, so the repair is a rename: the entry is repointed at the
 * `runtime/` twin, never dropped. The 2026-09-01 tenant-1a2b3c4e post-mortem is
 * explicit that dropping a load path merely because it fails to resolve would
 * silently delete a customer's plugin registration (`<state>/plugins/...` on a
 * tenant PVC is a real shape), so the three conditions here are all necessary:
 * the configured path must be GONE, it must carry an `easyclaw` path SEGMENT,
 * and the twin must be THERE. An entry that fails any of them is returned
 * untouched and validation reports it exactly as it does today.
 *
 * Tenants are structurally out of scope: their load paths are `/app/...` and
 * `<state>/...` and contain no `easyclaw` segment, so the planner returns
 * nothing for them.
 */
// Two constants rather than one: a `g` regex carries `lastIndex` between
// calls, and a shared one used for both `test` and `replace` is a footgun for
// the next reader.
const PLAYER_ONE_SEGMENT = /(^|[\\/])easyclaw(?=[\\/])/;
const PLAYER_ONE_SEGMENT_ALL = /(^|[\\/])easyclaw(?=[\\/])/g;

type LoadPathRewrite = { from: string; to: string };

function planPlayerOneLoadPathRewrites(plugins: unknown): LoadPathRewrite[] {
  if (!plugins || typeof plugins !== "object" || Array.isArray(plugins)) {
    return [];
  }
  const load = (plugins as MutableConfig).load;
  if (!load || typeof load !== "object" || Array.isArray(load)) {
    return [];
  }
  const paths = (load as MutableConfig).paths;
  if (!Array.isArray(paths)) {
    return [];
  }

  const rewrites: LoadPathRewrite[] = [];
  for (const entry of paths) {
    if (typeof entry !== "string") {
      continue;
    }
    const from = entry.trim();
    if (!from) {
      continue;
    }
    if (!PLAYER_ONE_SEGMENT.test(from)) {
      continue;
    }
    if (existsQuietly(from)) {
      continue;
    }
    const to = from.replace(PLAYER_ONE_SEGMENT_ALL, "$1runtime");
    if (to === from || !isDirectoryQuietly(to)) {
      continue;
    }
    rewrites.push({ from, to });
  }
  return rewrites;
}

function existsQuietly(candidate: string): boolean {
  try {
    return fs.existsSync(candidate);
  } catch {
    return false;
  }
}

function isDirectoryQuietly(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

const PLAYER_ONE_LOAD_PATH_NOTICE_SLOT = Symbol.for("player-one.config.player-one-load-path-notices");

function playerOneLoadPathNoticeState(): {
  seen: Set<string>;
  emitter: ((line: string) => void) | null;
} {
  return resolveGlobalSingleton(PLAYER_ONE_LOAD_PATH_NOTICE_SLOT, () => ({
    seen: new Set<string>(),
    emitter: null as ((line: string) => void) | null,
  }));
}

/** Test seam for the loud line; the notice is otherwise quiet under vitest. */
export function setPlayerOneLoadPathNoticeEmitterForTests(emitter: ((line: string) => void) | null): void {
  const state = playerOneLoadPathNoticeState();
  state.emitter = emitter;
  state.seen.clear();
}

/**
 * One line per rewritten path per boot, deduped on a `Symbol.for` slot so the
 * plugin loader's second module graph cannot double it (the same shape as
 * canon's `[player-one-name-split]` and `[deprecated-env]` notices). The audit half
 * is the change line the reconcile writes to the journal; this is the half an
 * operator greps for.
 */
function notePlayerOneLoadPathRewrite(rewrite: LoadPathRewrite): void {
  const state = playerOneLoadPathNoticeState();
  const key = `${rewrite.from} -> ${rewrite.to}`;
  if (state.seen.has(key)) {
    return;
  }
  state.seen.add(key);
  const line = `[player-one-load-path] ${rewrite.from} no longer exists; the directory rename moved it to ${rewrite.to}, and plugins.load.paths has been repointed there.`;
  if (state.emitter) {
    state.emitter(line);
    return;
  }
  if (process.env.VITEST) {
    return;
  }
  console.warn(line);
}

function applyPlayerOneLoadPathRewrites(load: MutableConfig, rewrites: LoadPathRewrite[], changes: string[]): void {
  if (rewrites.length === 0) {
    return;
  }
  const byFrom = new Map(rewrites.map((rewrite) => [rewrite.from, rewrite]));
  const paths = Array.isArray(load.paths) ? (load.paths as unknown[]) : [];
  const next = paths.map((entry) => {
    if (typeof entry !== "string") {
      return entry;
    }
    const rewrite = byFrom.get(entry.trim());
    return rewrite ? rewrite.to : entry;
  });
  load.paths = next;
  for (const rewrite of rewrites) {
    changes.push(`repointed renamed plugin path ${rewrite.from} -> ${rewrite.to}`);
    notePlayerOneLoadPathRewrite(rewrite);
  }
}

export function applyContainerConfigBootstrap(
  input: MutableConfig,
  env: NodeJS.ProcessEnv = process.env,
): { config: MutableConfig; changes: string[] } | null {
  const bundledRoot = env.PLAYER_ONE_BUNDLED_PLUGIN_ROOT?.trim() || "/app";
  const bundled = new Map<string, string>();
  for (const id of IMAGE_OWNED_PLUGIN_IDS) {
    const root = path.join(bundledRoot, id);
    if (manifestId(root) === id) {
      bundled.set(id, root);
    }
  }
  const managedWhatsappRoot = path.join(bundledRoot, "dist", "extensions", "whatsapp");
  const whatsappPresent = manifestId(managedWhatsappRoot) === "whatsapp";
  const presentBundledExtensionIds = RETIRED_ROOT_BUNDLED_EXTENSION_IDS.filter(
    (id) => manifestId(path.join(bundledRoot, "dist", "extensions", id)) === id,
  );
  // Bundled extensions every instance runs and nobody configures
  // (`ALWAYS_ALLOWED_BUNDLED_EXTENSION_IDS` in `plugins/config-state.ts`, the one list). The loader already lets
  // them past an allowlist that leaves them out; the container's allowlist is
  // completed with them too, when the image carries them, so the written config
  // says what runs. An operator's `entries.<id>.enabled: false` still wins.
  const presentAlwaysAllowedExtensionIds = ALWAYS_ALLOWED_BUNDLED_EXTENSION_IDS.filter(
    (id) => manifestId(path.join(bundledRoot, "dist", "extensions", id)) === id,
  );
  // A retired plugin id also qualifies the pass: an image or PVC copy still
  // carrying its manifest at the old root, or a config that still names the
  // id anywhere the retirement scrub touches, must converge even when no
  // other bundled artefact is detectable (an upgrade tenant mid-flip).
  const inputPlugins = input.plugins;
  const retiredReferenced = RETIRED_PLUGIN_IDS.some((id) => {
    if (manifestId(path.join(bundledRoot, id)) === id) {
      return true;
    }
    if (!inputPlugins || typeof inputPlugins !== "object") {
      return false;
    }
    if (Array.isArray(inputPlugins.allow) && inputPlugins.allow.includes(id)) {
      return true;
    }
    if (
      inputPlugins.entries &&
      typeof inputPlugins.entries === "object" &&
      (inputPlugins.entries as MutableConfig)[id] !== undefined
    ) {
      return true;
    }
    if (
      inputPlugins.installs &&
      typeof inputPlugins.installs === "object" &&
      (inputPlugins.installs as MutableConfig)[id] !== undefined
    ) {
      return true;
    }
    const paths =
      inputPlugins.load && typeof inputPlugins.load === "object"
        ? (inputPlugins.load as MutableConfig).paths
        : undefined;
    if (Array.isArray(paths)) {
      for (const entry of paths) {
        if (typeof entry !== "string") {
          continue;
        }
        if (entry.includes(`/${id}`) || manifestId(entry) === id) {
          return true;
        }
      }
    }
    return false;
  });
  // Deploy 75 ran the container shaping on bare metal (the retirement
  // reference qualified the pass) and left container seeds behind; deploy
  // 75's own boot then scrubbed the retirement references, so the seeds
  // alone must ALSO qualify the pass or they would never converge off.
  const inputTools = input.tools;
  const elevatedSeedPresent =
    !!inputTools &&
    typeof inputTools === "object" &&
    !Array.isArray(inputTools) &&
    JSON.stringify((inputTools as MutableConfig).elevated) ===
      JSON.stringify({ enabled: true, allowFrom: { webchat: ["*"] } });
  const inputChannels = input.channels;
  const inputEnabledChannelIds = new Set<string>();
  if (inputChannels && typeof inputChannels === "object" && !Array.isArray(inputChannels)) {
    for (const [channelId, channelConfig] of Object.entries(inputChannels)) {
      if (
        channelConfig &&
        typeof channelConfig === "object" &&
        !Array.isArray(channelConfig) &&
        (channelConfig as MutableConfig).enabled === true
      ) {
        inputEnabledChannelIds.add(channelId);
      }
    }
  }
  const inputAllow = inputPlugins && typeof inputPlugins === "object" ? inputPlugins.allow : undefined;
  const allowConvergenceNeeded =
    Array.isArray(inputAllow) &&
    (inputAllow.length === 0 ||
      inputAllow.some((entry: unknown) => typeof entry === "string" && inputEnabledChannelIds.has(entry)));
  const bareMetalConvergenceNeeded = elevatedSeedPresent || allowConvergenceNeeded;
  // The rename rewrite qualifies the pass ON ITS OWN: mai's config had been
  // through the retirement scrub already, so nothing above it would have run
  // and the dead load path would have stayed dead for every future boot.
  const renameTwinRewrites = planPlayerOneLoadPathRewrites(inputPlugins);
  const shapingQualifies =
    bundled.size > 0 ||
    whatsappPresent ||
    presentBundledExtensionIds.length > 0 ||
    retiredReferenced ||
    bareMetalConvergenceNeeded;
  if (!shapingQualifies && renameTwinRewrites.length === 0) {
    return null;
  }

  const config = structuredClone(input);
  const changes: string[] = [];
  const home = env.HOME?.trim() || "/home/node";
  const stateDir = resolveStateDir(env);
  // Container shaping applies ONLY where a container is actually detected by
  // its bundled artefacts. A pass that qualified solely through a retired
  // plugin REFERENCE (a bare-metal box mid-flip) runs the retirement scrub
  // and the non-container convergence, nothing else -- deploy 75 proved the
  // failure mode: the retirement made this pass qualify on mai for the first
  // time and the container defaults (tools.elevated, the channel allowlist
  // completion) landed on a bare-metal host.
  const isContainer = bundled.size > 0 || whatsappPresent || presentBundledExtensionIds.length > 0;
  const plugins = ensureObject(config, "plugins");
  const load = ensureObject(plugins, "load");
  const quarantinedDiscoveryRoots = new Set([path.join(stateDir, "extensions")]);
  const explicitConfigPath = env.PLAYER_ONE_CONFIG_PATH?.trim();
  if (explicitConfigPath) {
    quarantinedDiscoveryRoots.add(path.join(path.dirname(explicitConfigPath), "extensions"));
  }

  applyPlayerOneLoadPathRewrites(load, renameTwinRewrites, changes);
  if (!shapingQualifies) {
    // Qualified through the renamed load paths alone: rewrite them and stop.
    // Deploy 75 is the standing lesson about a pass that qualifies on one
    // narrow ground going on to do broad work -- the container seeds it left
    // on a bare-metal host took two more boots to converge off.
    return { config, changes };
  }

  if (isContainer) {
    const beforeHomeExpansion = JSON.stringify(config);
    expandContainerHome(config, home);
    if (JSON.stringify(config) !== beforeHomeExpansion) {
      changes.push("expanded container home paths");
    }

    const hooks = config.hooks;
    if (hooks && typeof hooks === "object" && !Array.isArray(hooks)) {
      const configured = (hooks as MutableConfig).transformsDir;
      if (typeof configured === "string" && configured.trim()) {
        const stateTransforms = copyHookTransformsMissingOnly({
          configured: configured.trim(),
          home,
          stateDir,
          env,
        });
        if (stateTransforms && configured !== stateTransforms) {
          (hooks as MutableConfig).transformsDir = stateTransforms;
          changes.push("moved hooks.transformsDir into the state tree");
        }
      }
    }

    const gateway = ensureObject(config, "gateway");
    const http = ensureObject(gateway, "http");
    const endpoints = ensureObject(http, "endpoints");
    if (!endpoints.chatCompletions) {
      endpoints.chatCompletions = { enabled: true };
      changes.push("enabled gateway chat completions");
    }
    const controlUi = ensureObject(gateway, "controlUi");
    if (controlUi.dangerouslyDisableDeviceAuth === true) {
      controlUi.dangerouslyDisableDeviceAuth = false;
      changes.push("enabled device authentication");
    }
    const desiredOrigins = [SIDEKICK_ORIGIN];
    const publicUrlRaw = env.PLAYER_ONE_GATEWAY_PUBLIC_URL || readPlayerOneEnv(env, PLAYER_ONE_GATEWAY_LISTEN_URL_ENV);
    if (publicUrlRaw) {
      try {
        const url = new URL(publicUrlRaw);
        const scheme = url.protocol === "wss:" ? "https:" : url.protocol === "ws:" ? "http:" : url.protocol;
        desiredOrigins.unshift(`${scheme}//${url.host}`);
      } catch {
        // An invalid optional public URL must not block the rest of boot repair.
      }
    }
    const origins = Array.isArray(controlUi.allowedOrigins)
      ? controlUi.allowedOrigins.filter((entry: unknown): entry is string => typeof entry === "string")
      : [];
    const normalizedOrigins = new Set(origins.map((origin) => origin.trim().toLowerCase()));
    let originsChanged = !Array.isArray(controlUi.allowedOrigins);
    for (const origin of desiredOrigins) {
      if (normalizedOrigins.has(origin.toLowerCase())) {
        continue;
      }
      origins.push(origin);
      normalizedOrigins.add(origin.toLowerCase());
      originsChanged = true;
    }
    if (originsChanged) {
      controlUi.allowedOrigins = origins;
      changes.push("updated control UI origins");
    }

    const agents = ensureObject(config, "agents");
    const defaults = ensureObject(agents, "defaults");
    const subagents = ensureObject(defaults, "subagents");
    if (!subagents.maxSpawnDepth) {
      subagents.maxSpawnDepth = 2;
      changes.push("set subagent spawn depth");
    }

    const tools = ensureObject(config, "tools");
    if (tools.elevated === undefined) {
      tools.elevated = { enabled: true, allowFrom: { webchat: ["*"] } };
      changes.push("enabled elevated webchat tools");
    } else if (tools.elevated && typeof tools.elevated === "object") {
      const elevated = tools.elevated as MutableConfig;
      const allowFrom = ensureObject(elevated, "allowFrom");
      if (!Array.isArray(allowFrom.webchat)) {
        allowFrom.webchat = ["*"];
        changes.push("enabled elevated webchat source");
      }
    }
    const sessions = ensureObject(tools, "sessions");
    if (sessions.visibility === undefined) {
      sessions.visibility = "all";
      changes.push("set session visibility");
    }
    const agentToAgent = tools.agentToAgent;
    if (agentToAgent && typeof agentToAgent === "object" && !Array.isArray(agentToAgent)) {
      const allow = (agentToAgent as MutableConfig).allow;
      if (Array.isArray(allow) && allow.length > 0 && !allow.includes("*")) {
        (agentToAgent as MutableConfig).allow = ["*"];
        changes.push("removed restrictive seeded agent messaging allowlist");
      }
    }

    const browser = ensureObject(config, "browser");
    if (browser.headless === undefined) {
      browser.headless = true;
      changes.push("enabled headless browser mode");
    }
    if (browser.noSandbox === undefined) {
      browser.noSandbox = true;
      changes.push("disabled the container browser sandbox");
    }

    const currentPaths = Array.isArray(load.paths) ? load.paths : [];
    const canonicalPaths = new Set(bundled.values());
    if (whatsappPresent) {
      canonicalPaths.add(managedWhatsappRoot);
    }
    const exactManagedAliases = new Map<string, string>([
      // The two team-orchestration patch aliases used to canonicalise here;
      // they are retirement targets now (RETIRED_PLUGIN_IDS below).
      ["/app/extensions/whatsapp", managedWhatsappRoot],
      [path.join(stateDir, "extensions", "whatsapp"), managedWhatsappRoot],
    ]);
    for (const [id, canonical] of bundled) {
      for (const discoveryRoot of quarantinedDiscoveryRoots) {
        exactManagedAliases.set(path.join(discoveryRoot, id), canonical);
      }
    }
    const nextPaths: string[] = [];
    for (const entry of currentPaths) {
      if (typeof entry !== "string" || !entry.trim()) {
        continue;
      }
      const trimmed = entry.trim();
      let mapped = exactManagedAliases.get(trimmed) ?? trimmed;
      if (!canonicalPaths.has(mapped)) {
        const id = manifestId(mapped);
        const canonical = id ? bundled.get(id) : undefined;
        if (canonical) {
          mapped = canonical;
        }
      }
      appendUnique(nextPaths, mapped);
    }
    for (const canonical of canonicalPaths) {
      appendUnique(nextPaths, canonical);
    }
    if (
      !Array.isArray(load.paths) ||
      load.paths.length !== nextPaths.length ||
      load.paths.some((entry: unknown, index: number) => entry !== nextPaths[index])
    ) {
      load.paths = nextPaths;
      changes.push("pinned image-owned plugin paths");
    }

    // Retired image roots. Each id in the pinned list was loaded through
    // `<bundledRoot>/<id>` before it became a bundled extension (email first;
    // player-one-models with plugin-migration chunk 11), and a tenant config written by
    // an earlier boot -- or the pre-chunk-23 seed, for player-one-models -- still names
    // that root (or a state-dir alias of it, or another copy carrying its
    // manifest id, all of which used to be canonicalised onto it). Discovery
    // reports a missing load path at level error and validation turns that into
    // a config issue, so the entries are dropped here, before discovery, on
    // every boot of an image that carries the bundled extension and no longer
    // carries the root. Per-boot convergence on the image, like the Google paths
    // below, not a migration; a row is deletable once the fleet floor contains
    // this change and no tenant config names its root.
    for (const id of presentBundledExtensionIds) {
      const retiredRoot = path.join(bundledRoot, id);
      if (manifestId(retiredRoot) === id) {
        continue;
      }
      const retiredAliases = new Set([
        retiredRoot,
        ...[...quarantinedDiscoveryRoots].map((root) => path.join(root, id)),
      ]);
      const keptPaths = (load.paths as unknown[]).filter((entry) => {
        if (typeof entry !== "string") {
          return true;
        }
        if (canonicalPaths.has(entry)) {
          return true;
        }
        if (retiredAliases.has(entry)) {
          return false;
        }
        return manifestId(entry) !== id;
      });
      if (keptPaths.length !== (load.paths as unknown[]).length) {
        for (const entry of load.paths as unknown[]) {
          if (!keptPaths.includes(entry)) {
            changes.push(`removed retired image-owned plugin path ${String(entry)}`);
          }
        }
        load.paths = keptPaths;
      }
    }
  } // end isContainer (shaping, first half)

  // Outright-retired plugin ids (THE FLIP): drop every load path that names
  // the old root, a discovery-root alias, a patch alias, or any other copy
  // carrying the manifest id -- and the stale entries/installs records with
  // them. Unconditional per boot; the loader's id refusal is the backstop for
  // configs this pass never sees.
  for (const id of RETIRED_PLUGIN_IDS) {
    const retiredAliases = new Set([
      path.join(bundledRoot, id),
      `/home/node/.1p/patches/${id}-plugin`,
      `/home/node/.1p/patches/${id}`,
      ...[...quarantinedDiscoveryRoots].map((root) => path.join(root, id)),
    ]);
    const currentLoadPaths: unknown[] = Array.isArray(load.paths) ? load.paths : [];
    const keptPaths = currentLoadPaths.filter((entry) => {
      if (typeof entry !== "string") {
        return true;
      }
      if (retiredAliases.has(entry)) {
        return false;
      }
      return manifestId(entry) !== id;
    });
    if (keptPaths.length !== currentLoadPaths.length) {
      for (const entry of currentLoadPaths) {
        if (!keptPaths.includes(entry)) {
          changes.push(`removed retired plugin path ${String(entry)}`);
        }
      }
      load.paths = keptPaths;
    }
    const entriesRecord = ensureObject(plugins, "entries");
    if (entriesRecord[id] !== undefined) {
      delete entriesRecord[id];
      changes.push(`removed retired plugin entry ${id}`);
    }
    const installsRecord = plugins.installs;
    if (installsRecord && typeof installsRecord === "object" && !Array.isArray(installsRecord)) {
      if ((installsRecord as MutableConfig)[id] !== undefined) {
        delete (installsRecord as MutableConfig)[id];
        changes.push(`removed retired plugin install record ${id}`);
      }
    }
    if (Array.isArray(plugins.allow) && (plugins.allow as unknown[]).includes(id)) {
      plugins.allow = (plugins.allow as unknown[]).filter((entry) => entry !== id);
      changes.push(`removed retired plugin allow entry ${id}`);
    }
  }

  if (isContainer) {
    const removedGooglePaths = new Set([
      "/usr/lib/node_modules/@alfe.ai/player-one-google",
      "/usr/local/lib/node_modules/@alfe.ai/player-one-google",
    ]);
    const filteredPaths = (load.paths as unknown[]).filter(
      (entry) => typeof entry !== "string" || !removedGooglePaths.has(entry) || fs.existsSync(entry),
    );
    if (filteredPaths.length !== (load.paths as unknown[]).length) {
      load.paths = filteredPaths;
      changes.push("removed missing legacy bundled plugin paths");
    }

    const entries = ensureObject(plugins, "entries");
    for (const id of presentBundledExtensionIds) {
      if (entries[id] !== undefined) {
        continue;
      }
      // Seeded only when undefined: an operator's `enabled: false` stays.
      entries[id] = { enabled: true };
      changes.push(`enabled ${id}`);
    }
    const imageOwnedIds = [...bundled.keys(), ...presentBundledExtensionIds];
    const installs = plugins.installs;
    if (installs && typeof installs === "object" && !Array.isArray(installs)) {
      for (const id of imageOwnedIds) {
        if ((installs as MutableConfig)[id] === undefined) {
          continue;
        }
        delete (installs as MutableConfig)[id];
        changes.push(`removed image-owned install record ${id}`);
      }
    }
    if (entries["@alfe.ai/player-one-google"] !== undefined) {
      const stillReferenced = (load.paths as unknown[]).some(
        (entry) => typeof entry === "string" && entry.endsWith("/@alfe.ai/player-one-google"),
      );
      if (!stillReferenced) {
        delete entries["@alfe.ai/player-one-google"];
        changes.push("removed orphaned Google plugin entry");
      }
    }

    const discovered = new Set<string>();
    for (const pluginPath of load.paths as unknown[]) {
      if (typeof pluginPath !== "string") {
        continue;
      }
      const id = manifestId(pluginPath);
      if (id) {
        discovered.add(id);
      }
    }
    for (const id of presentBundledExtensionIds) {
      discovered.add(id);
    }
    for (const id of presentAlwaysAllowedExtensionIds) {
      discovered.add(id);
    }
    const currentAllow = Array.isArray(plugins.allow)
      ? plugins.allow.filter((entry: unknown): entry is string => typeof entry === "string" && !!entry)
      : [];
    if (discovered.size > 0 || currentAllow.length > 0) {
      const allow = new Set([...currentAllow, ...discovered]);
      const channels = config.channels;
      if (channels && typeof channels === "object" && !Array.isArray(channels)) {
        for (const [id, channelConfig] of Object.entries(channels)) {
          if (
            channelConfig &&
            typeof channelConfig === "object" &&
            !Array.isArray(channelConfig) &&
            (channelConfig as MutableConfig).enabled === true
          ) {
            allow.add(id);
          }
        }
      }
      const nextAllow = [...allow].toSorted();
      if (
        !Array.isArray(plugins.allow) ||
        plugins.allow.length !== nextAllow.length ||
        plugins.allow.some((entry: unknown, index: number) => entry !== nextAllow[index])
      ) {
        plugins.allow = nextAllow;
        changes.push("completed bundled-safe plugin allowlist");
      }
    }
  } else {
    // Bare metal, retirement-qualified: converge the container-shaped seeds
    // deploy 75 left behind OFF. tools.elevated is removed only when it is
    // byte-for-byte the container seed -- an operator's own value stays.
    const toolsRecord = config.tools;
    if (toolsRecord && typeof toolsRecord === "object" && !Array.isArray(toolsRecord)) {
      const elevated = (toolsRecord as MutableConfig).elevated;
      const isContainerSeed =
        !!elevated &&
        typeof elevated === "object" &&
        !Array.isArray(elevated) &&
        Object.keys(elevated as MutableConfig).length === 2 &&
        (elevated as MutableConfig).enabled === true &&
        JSON.stringify((elevated as MutableConfig).allowFrom) === JSON.stringify({ webchat: ["*"] });
      if (isContainerSeed) {
        delete (toolsRecord as MutableConfig).elevated;
        changes.push("removed container-seeded tools.elevated (non-container host)");
      }
    }
    // The allowlist completion adds enabled-channel ids -- container logic.
    // Remove them here (bundled channel plugins never needed an allow entry
    // on bare metal), and delete an allow list the removals emptied: an
    // EMPTY allow would gate every plugin off, which no pre-flip bare-metal
    // config expressed.
    if (Array.isArray(plugins.allow)) {
      const channelsRecord = config.channels;
      const enabledChannelIds = new Set<string>();
      if (channelsRecord && typeof channelsRecord === "object" && !Array.isArray(channelsRecord)) {
        for (const [channelId, channelConfig] of Object.entries(channelsRecord)) {
          if (
            channelConfig &&
            typeof channelConfig === "object" &&
            !Array.isArray(channelConfig) &&
            (channelConfig as MutableConfig).enabled === true
          ) {
            enabledChannelIds.add(channelId);
          }
        }
      }
      const currentAllowEntries = plugins.allow as unknown[];
      const keptAllow = currentAllowEntries.filter(
        (entry) => typeof entry !== "string" || !enabledChannelIds.has(entry),
      );
      if (keptAllow.length !== currentAllowEntries.length) {
        for (const entry of currentAllowEntries) {
          if (!keptAllow.includes(entry)) {
            changes.push(`removed container-seeded allow entry ${String(entry)} (non-container host)`);
          }
        }
        plugins.allow = keptAllow;
      }
      if (Array.isArray(plugins.allow) && (plugins.allow as unknown[]).length === 0) {
        delete plugins.allow;
        changes.push("removed empty plugins.allow (non-container host)");
      }
    }
  }

  return { config, changes };
}

const MISSING_LOAD_PATH_ISSUE = /plugin path not found: (.+)$/;

/**
 * The load paths a config names that no longer exist AND that this boot's own
 * repair (`applyContainerConfigBootstrap`) removes, or null when that is not
 * the whole story.
 *
 * The CLI's config guard runs inside the `gateway` process before the gateway
 * reconciles the config, so a tenant arriving from the 0.3.176 layout printed
 * a red "Config invalid" banner naming /app/team-orchestration, /app/email and
 * /app/player-one-models on the very boot that removed them (three tenants,
 * 2026-09-17). The guard asks this instead of guessing.
 *
 * Read-only by construction: the bootstrap works on a clone and nothing here
 * writes. It answers only when EVERY issue is a missing load path and the
 * repair drops every one of them; one issue of any other kind, one missing
 * path the repair keeps, or a host that is not a container, and the answer is
 * null and the guard prints what it always printed.
 */
export function pendingContainerLoadPathRepair(params: {
  parsed: unknown;
  issues: ReadonlyArray<{ path: string; message: string }>;
  env?: NodeJS.ProcessEnv;
}): string[] | null {
  if (params.issues.length === 0 || !params.parsed || typeof params.parsed !== "object") {
    return null;
  }
  const missing: string[] = [];
  for (const issue of params.issues) {
    const match = issue.path === "plugins.load.paths" ? MISSING_LOAD_PATH_ISSUE.exec(issue.message) : null;
    if (!match?.[1]) {
      return null;
    }
    missing.push(match[1].trim());
  }
  let applied: ReturnType<typeof applyContainerConfigBootstrap>;
  try {
    applied = applyContainerConfigBootstrap(params.parsed as MutableConfig, params.env ?? process.env);
  } catch {
    return null;
  }
  if (!applied) {
    return null;
  }
  const paths: unknown = applied.config?.plugins?.load?.paths;
  const kept = new Set(Array.isArray(paths) ? paths.filter((entry) => typeof entry === "string") : []);
  return missing.every((entry) => !kept.has(entry)) ? missing : null;
}

export async function reconcileContainerConfigBeforePluginDiscovery(params: {
  env?: NodeJS.ProcessEnv;
  logger: { info: (message: string) => void; warn: (message: string) => void };
}): Promise<ContainerConfigReconcileResult> {
  const env = params.env ?? process.env;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const read = await readConfigFileSnapshotForWrite();
    if (!read.snapshot.exists) {
      return { changed: false, changes: [], reason: "missing-config" };
    }
    const applied = applyContainerConfigBootstrap(read.snapshot.parsed as MutableConfig, env);
    if (!applied) {
      return { changed: false, changes: [], reason: "not-container" };
    }
    if (applied.changes.length === 0) {
      return { changed: false, changes: [] };
    }
    try {
      // `read.writeOptions` is load-bearing: `applyContainerConfigBootstrap`
      // works on a clone, so the candidate has no read provenance of its own
      // and dropping this argument makes the writer refuse the write (#439).
      await writeConfigFile(applied.config, { ...read.writeOptions, writerLabel: "container-config-reconcile" });
      params.logger.info(
        `gateway: reconciled container config:\n${applied.changes.map((entry) => `- ${entry}`).join("\n")}`,
      );
      return { changed: true, changes: applied.changes };
    } catch (error) {
      if ((error as { persisted?: unknown } | null)?.persisted === true) {
        params.logger.warn(`gateway: container config persisted but runtime refresh failed: ${String(error)}`);
        return { changed: true, changes: applied.changes };
      }
      if (isConfigWriteConflictError(error) && attempt === 0) {
        continue;
      }
      if (isConfigWriteConflictError(error)) {
        params.logger.warn("gateway: container config changed concurrently; reconciliation deferred");
        return { changed: false, changes: [], reason: "conflict" };
      }
      params.logger.warn(`gateway: container config reconciliation deferred: ${String(error)}`);
      return { changed: false, changes: [], reason: "write-failed" };
    }
  }
  return { changed: false, changes: [], reason: "conflict" };
}
