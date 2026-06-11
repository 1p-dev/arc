/**
 * Live cache of component versions injected into the system prompt.
 *
 * Mirrors the four values the Settings → Site panel surfaces in the UI
 * (see `ui/src/pages/Settings.tsx` → `versionRows`) -- ONLY those sources,
 * no new probes:
 *
 *   - Gateway ← resolvePlatformVersion() (see below)
 *   - Fold    ← foldHealth() `.version`
 *   - Voice   ← VoiceTunnelClient.status().voiceBotVersion
 *   - Search  ← getSearchIndexerStatus() `.version`
 *
 * Gateway and the orchestration plugin ship from one repo and are stamped
 * from the same release tag, so there is a SINGLE "Gateway" version, not a
 * separate "Orchestrator" line. `resolvePlatformVersion()` accounts for both
 * deploy paths:
 *   - Docker/CI: BUILD_VERSION (release tag) is stamped into BOTH
 *     openclaw/package.json and plugin/build-info.json (identical).
 *   - Bare metal: plugin/build-info.json gets "<latest-tag>-dev.<utc>"; the
 *     gateway package.json may stay at the 0.0.0 sentinel.
 * build-info.json is the only source stamped on both paths, so it wins; the
 * gateway package.json and a dev timestamp are fallbacks.
 *
 * Storage is a module-level `let` — there is no disk persistence, so the
 * cache clears the moment the gateway restarts (typically how a deploy
 * lands a new version). Next refresh tick repopulates it from the live
 * sources.
 *
 * Refresh shape:
 *   - Sync sources (Gateway / Voice) are read on every
 *     `getComponentVersions()` call -- they are already in-process and
 *     have no I/O cost.
 *   - Async sources (Fold / Search) are refreshed in the background by
 *     `startComponentVersionRefresh()`. Until the first refresh completes
 *     they read as `undefined` and the prompt builder omits their lines
 *     (per the operator-chosen "omit missing" rule).
 *
 * Failure: any source that errors leaves its slot as `undefined`. No
 * stale fallback, no "unknown" placeholder.
 */

import * as fs from "fs";
import * as nodePath from "path";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";

import { getBuildInfo, readRawBuildInfoVersion } from "./build-info.js";
import { foldHealth, foldStatus } from "./tools/fold-manager.js";
import { getSearchIndexerStatus } from "./events/search-indexer.js";

export interface ComponentVersions {
  gateway?: string;
  fold?: string;
  voice?: string;
  search?: string;
}

const REFRESH_INTERVAL_MS = 5 * 60 * 1000;

let foldVersion: string | undefined;
let searchVersion: string | undefined;
let refreshTimer: NodeJS.Timeout | null = null;

/** A version string that carries real build identity, i.e. not the empty
 *  string and not the bare `0.0.0` sentinel an unstamped build ships. */
function isStampedVersion(v: unknown): v is string {
  return typeof v === "string" && v.length > 0 && v !== "0.0.0";
}

/** Read the running gateway's `openclaw/package.json` `.version`. */
function readOpenclawPackageVersion(): string | undefined {
  try {
    // Prefer the direct require.resolve, but modern openclaw builds don't
    // list `./package.json` in their exports map, so we have to fall back
    // to walking up from the package's main entry to find the file.
    let pkgPath: string | undefined;
    try {
      pkgPath = require.resolve("openclaw/package.json");
    } catch {
      try {
        const mainPath = require.resolve("openclaw");
        let dir = nodePath.dirname(mainPath);
        for (let i = 0; i < 8; i++) {
          const candidate = nodePath.join(dir, "package.json");
          if (fs.existsSync(candidate)) {
            const raw = fs.readFileSync(candidate, "utf-8");
            if (JSON.parse(raw)?.name === "openclaw") {
              pkgPath = candidate;
              break;
            }
          }
          const parent = nodePath.dirname(dir);
          if (parent === dir) break;
          dir = parent;
        }
      } catch { /* fall through to undefined */ }
    }
    if (!pkgPath) return undefined;
    const raw = fs.readFileSync(pkgPath, "utf-8");
    const v = JSON.parse(raw)?.version;
    return typeof v === "string" && v.length > 0 ? v : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The single platform ("Gateway") version. Gateway and the orchestration
 * plugin build from one repo and stamp from the same release tag, so we
 * surface one value -- resolved so it's correct on BOTH deploy paths:
 *
 *   1. plugin/build-info.json -- stamped on Docker/CI (release tag) AND on
 *      bare metal ("<latest-tag>-dev.<utc>"); the only source covering both.
 *   2. openclaw/package.json -- stamped in Docker; defensive fallback if
 *      build-info is somehow missing or a bare sentinel.
 *   3. dev timestamp from getBuildInfo() -- pure local run, nothing stamped.
 */
function resolvePlatformVersion(): string | undefined {
  const fromBuildInfo = readRawBuildInfoVersion();
  if (isStampedVersion(fromBuildInfo)) return fromBuildInfo;
  const fromPackage = readOpenclawPackageVersion();
  if (isStampedVersion(fromPackage)) return fromPackage;
  return getBuildInfo().version || undefined;
}

function readVoiceVersion(): string | undefined {
  try {
    const client = (globalThis as any).__voiceTunnelClient as
      | { status: () => { voiceBotVersion: string | null } }
      | null
      | undefined;
    const v = client?.status?.()?.voiceBotVersion;
    return typeof v === "string" && v.length > 0 ? v : undefined;
  } catch {
    return undefined;
  }
}

async function refreshFold(): Promise<void> {
  try {
    if (!foldStatus().configured) {
      foldVersion = undefined;
      return;
    }
    const health = await foldHealth();
    const v = (health as any)?.version;
    foldVersion = typeof v === "string" && v.length > 0 ? v : undefined;
  } catch {
    foldVersion = undefined;
  }
}

async function refreshSearch(): Promise<void> {
  try {
    const status = await getSearchIndexerStatus();
    const v = status?.version;
    searchVersion = typeof v === "string" && v.length > 0 ? v : undefined;
  } catch {
    searchVersion = undefined;
  }
}

async function refreshAllAsync(): Promise<void> {
  await Promise.all([refreshFold(), refreshSearch()]);
}

/**
 * Kick off an immediate refresh of the async sources and schedule the
 * periodic refresh. Idempotent — safe to call multiple times. Should be
 * called once during plugin boot (see `boot/init.ts`).
 */
export function startComponentVersionRefresh(): void {
  if (refreshTimer) return;
  void refreshAllAsync();
  refreshTimer = setInterval(() => {
    void refreshAllAsync();
  }, REFRESH_INTERVAL_MS);
  // Don't let this timer keep the process alive at shutdown.
  refreshTimer.unref?.();
}

/** Read the current cached versions. Cheap, no I/O. */
export function getComponentVersions(): ComponentVersions {
  return {
    gateway: resolvePlatformVersion(),
    fold: foldVersion,
    voice: readVoiceVersion(),
    search: searchVersion,
  };
}

/**
 * Register the `platform.versions` gateway RPC so the Settings UI can
 * consume the same cache that the system-prompt block uses. One source
 * of truth on the server, two surfaces (system prompt + Site settings).
 *
 * The RPC kicks a fresh refresh of the async sources (Fold + Search)
 * BEFORE responding. This mirrors the live-call pattern that Settings
 * used to follow (one `search.indexer.status` + one `fold.status` per
 * Settings open) -- on k8s the gateway and search-indexer pods start
 * at the same time, so the boot-time refresh can land while the
 * indexer is still cold, leaving `searchVersion` stuck as undefined
 * for the full 5-min cache window. Refreshing on RPC call closes that
 * gap, and the prompt-builder's cached reads benefit as a side-effect.
 *
 * Sync sources (Gateway / Voice) are already in-process and read on each
 * call regardless.
 */
export function registerComponentVersionsRpc(api: OpenClawPluginApi): void {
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
  if (v.gateway) lines.push(`- Gateway: v${v.gateway}`);
  if (v.fold) lines.push(`- Fold: v${v.fold}`);
  if (v.voice) lines.push(`- Voice: v${v.voice}`);
  if (v.search) lines.push(`- Search: v${v.search}`);
  if (lines.length === 0) return "";
  return ["## Component versions", ...lines].join("\n");
}
