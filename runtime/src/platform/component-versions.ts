/**
 * Live cache of component versions injected into the system prompt.
 *
 * Mirrors the four values the Admin → Runtime page surfaces in the UI
 * (see `ui/src/pages/Settings.tsx` → `versionRows`) -- ONLY those sources,
 * no new probes:
 *
 *   - Runtime ← resolvePlatformVersion() (see below)
 *   - Fold    ← foldHealth() `.version`
 *   - Voice   ← the tunnel slot's client, status().voiceBotVersion
 *   - Search  ← getSearchIndexerStatus() `.version`
 *
 * Runtime and the orchestration plugin ship from one repo and one running
 * instance, so there is a SINGLE "Runtime" version, not a separate
 * "Orchestrator" line. `resolvePlatformVersion()` (below) renders it:
 *   - Docker/CI (rolled to k8s): the release tag is stamped into the runtime
 *     package.json + plugin build-info, so the tag shows.
 *   - Bare metal / local: the deploy stamps the runtime build time into the
 *     package.json dev version, which we render as a plain `M.D.HHMM` date --
 *     the last time the runtime was built, uniform with UI / Voice / Search.
 *
 * Storage is in-process only — there is no disk persistence, so the cache
 * clears the moment the runtime restarts (typically how a deploy lands a new
 * version). Next refresh tick repopulates it from the live sources. It sits on
 * a process-wide slot rather than in module scope: the plugin's boot STARTS
 * the refresh through the `player-one-component-versions` seam, which the plugin
 * loader evaluates in a second module graph, while the prompt builder READS
 * the cache from the runtime's graph. Two module-scoped caches would leave
 * the builder's copy empty for ever, and the block would simply be absent
 * from every prompt -- no error, no log line.
 *
 * Refresh shape:
 *   - Sync sources (Runtime / Voice) are read on every
 *     `getComponentVersions()` call -- they are already in-process and
 *     have no I/O cost.
 *   - Async sources (Fold / Search) are refreshed in the background by
 *     `startComponentVersionRefresh()`. Until the first refresh completes
 *     they read as `undefined` and the prompt builder omits their lines
 *     (per the operator-chosen "omit missing" rule).
 *
 * Failure: a source that errors or answers without a version KEEPS its last
 * known value. Only an explicit "not configured" signal clears a slot.
 *
 * This block is part of the cacheable shared system prefix, so a slot that
 * empties on a blip and refills on the next good refresh REWRITES that prefix
 * twice, and Anthropic's tools -> system -> messages hierarchy then invalidates
 * every message token behind it. A stale version string is harmless; a prefix
 * that moves under a long thread is not. See #631.
 */

import * as fs from "fs";
import { createRequire } from "node:module";
import * as nodePath from "path";
import { PLAYER_ONE_PACKAGE_NAME, isPlayerOnePackageName } from "../canon/package-name.js";
import { registerMaintenanceJob } from "../gateway/maintenance-scheduler.js";
import { foldHealth, foldStatus } from "../knowledge/fold-manager.js";
import type { PlayerOnePluginApi } from "../plugins/types.js";
import { getSearchIndexerStatus } from "../search/search-indexer.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { voiceTunnelSlot } from "../voice/tunnel-slot.js";
import { getPlayerOneBuildInfo as getBuildInfo } from "./build-info.js";

// The plugin bundle is CommonJS, so the package probe below always had a live
// `require`; this module is ESM, and a bare `require` here would be a
// ReferenceError caught into "unknown" -- the probe would go dead silently.
const require = createRequire(import.meta.url);

export interface ComponentVersions {
  gateway?: string;
  fold?: string;
  voice?: string;
  search?: string;
}

const REFRESH_INTERVAL_MS = 5 * 60 * 1000;

type ComponentVersionsState = {
  foldVersion: string | undefined;
  searchVersion: string | undefined;
  /** Takes the refresh's job off the maintenance scheduler; null while it is not on it. */
  unregister: (() => void) | null;
  /** The platform version, resolved once per process (chunk 22, F4). */
  platformVersion: string | undefined;
};

const state = resolveGlobalSingleton<ComponentVersionsState>(
  Symbol.for("player-one.platform.component-versions"),
  () => ({
    foldVersion: undefined,
    searchVersion: undefined,
    unregister: null,
    platformVersion: undefined,
  }),
);

/**
 * True only for a real release tag (e.g. "0.3.25" or "0.3.25-rc1"). Rejects the
 * dev/sentinel markers a non-release build ships: the bare `0.0.0`, the
 * `0.0.0-dev.*` package.json stamp, and any `...-dev.<timestamp>...` dev stamp
 * the deploy scripts bake (e.g. "0.3.25-dev.202606162215.0542cc5a"). Anything
 * that isn't a release falls through to a clean date stamp, keeping the Runtime
 * row uniform with UI / Voice / Search on bare metal.
 */
function isReleaseTag(v: unknown): v is string {
  return typeof v === "string" && v.length > 0 && v !== "0.0.0" && !v.startsWith("0.0.0-") && !/-dev\.\d/.test(v);
}

/**
 * Render the build time a dev stamp embeds as a clean `M.D.HHMM` date, matching
 * UI / Voice / Search. Dev stamps look like
 * `<base>-dev.<YYYYMMDDHHMM>[.<sha>|+<commit>]` -- the deploy scripts and the
 * non-CI Docker fallback all encode the build's UTC timestamp there. Returns
 * undefined when the string carries no such stamp.
 */
export function devDateFromStamp(v: string): string | undefined {
  const m = v.match(/-dev\.(\d{12})/);
  if (!m) {
    return undefined;
  }
  const ts = m[1]; // YYYYMMDDHHMM (UTC)
  const mo = Number(ts.slice(4, 6));
  const dd = Number(ts.slice(6, 8));
  return `${mo}.${dd}.${ts.slice(8, 10)}${ts.slice(10, 12)}`;
}

/** Read the running runtime's `player-one/package.json` `.version`. */
function readPlayerOnePackageVersion(): string | undefined {
  try {
    // Prefer the direct require.resolve, but the runtime does not list
    // `./package.json` in its exports map, so we have to fall back to
    // walking up from the package's main entry to find the file.
    let pkgPath: string | undefined;
    try {
      pkgPath = require.resolve("player-one/package.json");
    } catch {
      try {
        const mainPath = require.resolve(PLAYER_ONE_PACKAGE_NAME);
        let dir = nodePath.dirname(mainPath);
        for (let i = 0; i < 8; i++) {
          const candidate = nodePath.join(dir, "package.json");
          if (fs.existsSync(candidate)) {
            const raw = fs.readFileSync(candidate, "utf-8");
            if (isPlayerOnePackageName(JSON.parse(raw)?.name)) {
              pkgPath = candidate;
              break;
            }
          }
          const parent = nodePath.dirname(dir);
          if (parent === dir) {
            break;
          }
          dir = parent;
        }
      } catch {
        /* fall through to undefined */
      }
    }
    if (!pkgPath) {
      return undefined;
    }
    const raw = fs.readFileSync(pkgPath, "utf-8");
    const v = JSON.parse(raw)?.version;
    return typeof v === "string" && v.length > 0 ? v : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The single platform ("Runtime") version. Runtime and the orchestration plugin
 * build from one repo and ship as one running instance, so there is ONE value:
 *
 *   - Release builds (CI image rolled to k8s, or a released-tag host sync): a
 *     clean release tag is stamped into the runtime package.json (and the
 *     plugin build-info on CI). Shown verbatim, e.g. "0.3.25".
 *   - Dev / bare-metal builds: the deploy stamps the runtime build time into the
 *     package.json version as `<base>-dev.<utc>.<sha>`. We render that build
 *     time as a clean `M.D.HHMM` date -- "the last time the runtime was built".
 *
 * The runtime package.json is read first; the runtime's own build identity
 * (`getBuildInfo()`, the same stamped package.json) is the fallback. A pure
 * local run with nothing stamped reports the `0.0.0` sentinel.
 *
 * Resolved once per process: the file cannot change under a running runtime
 * (a deploy restarts it), and until chunk 22 this probe read package.json on
 * every context turn of every agent (F4).
 */
function resolvePlatformVersion(): string {
  if (state.platformVersion === undefined) {
    state.platformVersion = computePlatformVersion();
  }
  return state.platformVersion;
}

function computePlatformVersion(): string {
  const candidates = [readPlayerOnePackageVersion(), getBuildInfo().version];
  for (const v of candidates) {
    if (isReleaseTag(v)) {
      return v;
    }
  }
  for (const v of candidates) {
    const date = v ? devDateFromStamp(v) : undefined;
    if (date) {
      return date;
    }
  }
  return getBuildInfo().version;
}

function readVoiceVersion(): string | undefined {
  try {
    // The client sits on the voice domain's slot (chunk 12). This read looked
    // at `globalThis.__voiceTunnelClient` until chunk 22, a key nothing has
    // set since the client moved, so the Voice line had been silently absent.
    const v = voiceTunnelSlot().client?.status?.()?.voiceBotVersion;
    return typeof v === "string" && v.length > 0 ? v : undefined;
  } catch {
    return undefined;
  }
}

async function refreshFold(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return;
  }
  try {
    if (!foldStatus().configured) {
      // The only signal that genuinely means "there is no Fold version":
      // deconfiguring it. Everything else keeps the last known good value.
      state.foldVersion = undefined;
      return;
    }
    const health = await foldHealth({ signal });
    const v = (health as any)?.version;
    if (typeof v === "string" && v.length > 0) {
      state.foldVersion = v;
    }
  } catch {
    // Health blip: keep the last known value rather than dropping the line.
  }
}

async function refreshSearch(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return;
  }
  try {
    const status = await getSearchIndexerStatus({ signal });
    const v = status?.version;
    if (typeof v === "string" && v.length > 0) {
      state.searchVersion = v;
    }
    // A cold or unreachable indexer answers without a version. That is the
    // common case at boot on k8s, where runtime and indexer start together --
    // keep the last known value instead of dropping the line for a window.
  } catch {
    // Same for a hard failure.
  }
}

async function refreshAllAsync(signal?: AbortSignal): Promise<void> {
  await Promise.all([refreshFold(signal), refreshSearch(signal)]);
}

/**
 * Put the refresh of the async sources on the gateway's maintenance scheduler
 * (#13): a first refresh at the scheduler's start, then one every five
 * minutes, never in the same tick as another maintenance job. Idempotent and
 * process-wide -- safe to call multiple times. Called once from runtime boot
 * (`src/gateway/player-one-boot.ts`, chunk 23), and kept across an in-process
 * restart, which hands the job on to the next scheduler.
 */
export function startComponentVersionRefresh(): void {
  if (state.unregister) {
    return;
  }
  state.unregister = registerMaintenanceJob({
    name: "component-version-check",
    label: "Component version check",
    description: "Asks Fold and the search indexer which versions they run, for Site settings and the agents.",
    intervalMs: REFRESH_INTERVAL_MS,
    initialDelayMs: 0,
    run: ({ signal }) => refreshAllAsync(signal),
  });
}

/** Read the current cached versions. Cheap, no I/O. */
export function getComponentVersions(): ComponentVersions {
  return {
    gateway: resolvePlatformVersion(),
    fold: state.foldVersion,
    voice: readVoiceVersion(),
    search: state.searchVersion,
  };
}

/**
 * Register the `platform.versions` runtime RPC so the Settings UI can
 * consume the same cache that the system-prompt block uses. One source
 * of truth on the server, two surfaces (system prompt + Site settings).
 *
 * The RPC kicks a fresh refresh of the async sources (Fold + Search)
 * BEFORE responding. This mirrors the live-call pattern that Settings
 * used to follow (one `search.indexer.status` + one `fold.status` per
 * Settings open) -- on k8s the runtime and search-indexer pods start
 * at the same time, so the boot-time refresh can land while the
 * indexer is still cold, leaving `state.searchVersion` stuck as undefined
 * for the full 5-min cache window. Refreshing on RPC call closes that
 * gap, and the prompt-builder's cached reads benefit as a side-effect.
 *
 * Sync sources (Runtime / Voice) are already in-process and read on each
 * call regardless.
 */
export function registerComponentVersionsRpc(api: PlayerOnePluginApi): void {
  api.registerGatewayMethod("platform.versions", async ({ respond }: any) => {
    await refreshAllAsync();
    respond(true, getComponentVersions());
  });
}

/**
 * Build the `## Component versions` markdown block for system-prompt
 * injection. Returns the empty string when no versions are known --
 * callers `filter(Boolean)` so the section disappears entirely rather
 * than emitting a header with no rows.
 */
export function buildComponentVersionsSection(): string {
  const v = getComponentVersions();
  const lines: string[] = [];
  if (v.gateway) {
    lines.push(`- Gateway: v${v.gateway}`);
  }
  if (v.fold) {
    lines.push(`- Fold: v${v.fold}`);
  }
  if (v.voice) {
    lines.push(`- Voice: v${v.voice}`);
  }
  if (v.search) {
    lines.push(`- Search: v${v.search}`);
  }
  if (lines.length === 0) {
    return "";
  }
  return ["## Component versions", ...lines].join("\n");
}
