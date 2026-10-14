/**
 * Where this instance's own Fold lives: the URL, and nothing else.
 *
 * Split out of `fold-client.ts` because "is this endpoint ours" is a question
 * cheap modules need to answer. `context-sources/store.ts` is one: it is the
 * whole of the `player-one/plugin-sdk/context-sources` seam, a deliberately tiny
 * graph of 17 modules, and reaching this fact through the Fold client took that
 * graph to 3,507 -- the HTTP client, the request gate, the credential migration
 * and the vault behind it (measured 2026-09-03, before the split). The URL is
 * non-secret routing metadata read from the environment or the config file;
 * credentials and the client are a separate weight, and now a separate module.
 */

import { readFileSync } from "node:fs";
import { resolvePlayerOneConfigPath } from "../canon/paths.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

/**
 * The once-read endpoint config, held on the process rather than in module
 * scope.
 *
 * Plugin code reaches this through `player-one/plugin-sdk/*`, which the plugin loader
 * evaluates in its own graph. Two module scopes would mean two config caches,
 * read at different moments: one graph can answer `isFoldConfigured()` true
 * while the other answers false for the same process, and the two never
 * reconcile because neither ever re-reads.
 */
type FoldConfigBlock = {
  url: string | null;
  /** `fold.healthSweepMinutes`: how often the unindexed sweep runs. Null when unset. */
  healthSweepMinutes: number | null;
};

type FoldEndpointUrlState = {
  configCache: FoldConfigBlock | undefined;
};

const state = resolveGlobalSingleton<FoldEndpointUrlState>(
  Symbol.for("player-one.knowledge.fold-endpoint-url.state"),
  () => ({ configCache: undefined }),
);

function readFoldConfigFromPlayerOne(): FoldConfigBlock {
  if (state.configCache !== undefined) {
    return state.configCache;
  }
  try {
    // The config path is resolved by the canon, never spelled out: k8s and bare
    // metal put it in different places. Read once and cached below, so an
    // operator's edit needs a restart.
    const raw = readFileSync(resolvePlayerOneConfigPath(), "utf-8");
    const parsed = JSON.parse(raw) as { fold?: { url?: unknown; healthSweepMinutes?: unknown } };
    const url = typeof parsed?.fold?.url === "string" && parsed.fold.url.trim() ? parsed.fold.url.trim() : null;
    const minutes = parsed?.fold?.healthSweepMinutes;
    state.configCache = {
      url,
      healthSweepMinutes: typeof minutes === "number" && Number.isFinite(minutes) ? minutes : null,
    };
  } catch {
    state.configCache = { url: null, healthSweepMinutes: null };
  }
  return state.configCache;
}

export function resolveFoldUrl(): string | null {
  // The URL is non-secret routing metadata. Credential resolution and legacy
  // token migration are owned by fold-endpoint-credentials.
  const envUrl = process.env.FOLD_URL?.trim() || null;
  return envUrl ?? readFoldConfigFromPlayerOne().url;
}

export function isFoldConfigured(): boolean {
  return Boolean(resolveFoldUrl());
}

/** The resolved Fold endpoint URL (env-first, 1p.json fallback),
 *  trailing-slash-normalised. Null when unconfigured. Lets callers compare a
 *  stored `fold_endpoint_url` against the endpoint the client actually talks
 *  to -- healing a binding against the WRONG endpoint on multi-endpoint
 *  installs would corrupt it. */
export function getFoldBaseUrl(): string | null {
  const url = resolveFoldUrl();
  return url ? url.replace(/\/+$/, "") : null;
}

/** How often the unindexed sweep runs, in minutes. `PLAYER_ONE_FOLD_HEALTH_SWEEP_MINUTES`
 *  first, then `fold.healthSweepMinutes` in the config file, then null for the
 *  caller's default. Zero or negative means the operator turned it off, and is
 *  returned as 0 rather than folded into "unset" -- the difference between
 *  "disable this" and "say nothing" is the whole reason the knob exists. */
export function resolveFoldHealthSweepMinutes(): number | null {
  const raw = process.env.PLAYER_ONE_FOLD_HEALTH_SWEEP_MINUTES?.trim();
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) {
      return parsed <= 0 ? 0 : parsed;
    }
  }
  const configured = readFoldConfigFromPlayerOne().healthSweepMinutes;
  if (configured === null) {
    return null;
  }
  return configured <= 0 ? 0 : configured;
}

/** Drop the once-read config. Cleared by `resetFoldClientStateForTests`, which
 *  is where the whole of this state used to live. */
export function resetFoldEndpointUrlCacheForTests(): void {
  state.configCache = undefined;
}
