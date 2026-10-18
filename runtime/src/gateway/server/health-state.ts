import { resolveDefaultAgentId } from "../../agents/agent-scope.js";
import { getHealthSnapshot, toSlimHealth, type HealthSummary, type SlimHealthSummary } from "../../commands/health.js";
import { STATE_DIR, createConfigIO, loadConfig } from "../../config/config.js";
import { resolveMainSessionKey } from "../../config/sessions.js";
import { listSystemPresence } from "../../infra/system-presence.js";
import { getUpdateAvailable } from "../../infra/update-startup.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { normalizeMainKey } from "../../routing/session-key.js";
import { resolveGatewayAuth } from "../auth.js";
import type { Snapshot } from "../protocol/index.js";

// The UTC instant this runtime process started, captured once. Derived from
// process.uptime() rather than module-load time so a slow boot (module graph
// compilation happens before this file loads) doesn't shift the marker.
const BOOTED_AT_MS = Date.now() - Math.round(process.uptime() * 1000);

let presenceVersion = 1;
let healthVersion = 1;
let healthCache: HealthSummary | null = null;
// The slim projection of healthCache, served to the broadcast + hello paths
// (the UI only reads the agent roster). The full healthCache is kept for the
// CLI `health` RPC.
let slimHealthCache: SlimHealthSummary | null = null;
let healthRefresh: Promise<HealthSummary> | null = null;
let broadcastHealthUpdate: ((snap: SlimHealthSummary) => void) | null = null;

const logHealthState = createSubsystemLogger("gateway/health");

/**
 * Budget for the refresh's synchronous work. The refresh runs on a timer for the
 * life of the runtime, so anything slow in its blocking phases surfaces to users
 * as a mid-reply hiccup. Above this budget the cost is worth a line; below it the
 * refresh stays silent, which keeps a timer that runs every five minutes, and a
 * refresh on every client connect, out of the log.
 *
 * The line exists because the event-loop monitor reports only that something
 * blocked, never what: a stall was attributed to this refresh for two months on
 * cadence alone, and the phase split is what settles that question. Keep the two
 * phases named separately, because they fail for different reasons -- prepare
 * grows with agents and session stores, publish grows with connected clients.
 */
const HEALTH_REFRESH_SYNC_BUDGET_MS = 150;

export function buildGatewaySnapshot(): Snapshot {
  const cfg = loadConfig();
  const configPath = createConfigIO().configPath;
  const defaultAgentId = resolveDefaultAgentId(cfg);
  const mainKey = normalizeMainKey(cfg.session?.mainKey);
  const mainSessionKey = resolveMainSessionKey(cfg);
  const scope = cfg.session?.scope ?? "per-sender";
  const presence = listSystemPresence();
  const uptimeMs = Math.round(process.uptime() * 1000);
  const auth = resolveGatewayAuth({ authConfig: cfg.gateway?.auth, env: process.env });
  const updateAvailable = getUpdateAvailable() ?? undefined;
  // Health is async; caller should await getHealthSnapshot and replace later if needed.
  const emptyHealth: unknown = {};
  return {
    presence,
    health: emptyHealth,
    stateVersion: { presence: presenceVersion, health: healthVersion },
    uptimeMs,
    bootedAtMs: BOOTED_AT_MS,
    // Surface resolved paths so UIs can display the true config location.
    configPath,
    stateDir: STATE_DIR,
    sessionDefaults: {
      defaultAgentId,
      mainKey,
      mainSessionKey,
      scope,
    },
    authMode: auth.mode,
    updateAvailable,
  };
}

/**
 * The instant this runtime process started, as the hello snapshot reports it.
 * Exported so other surfaces (`instance.overview`) quote the same marker rather
 * than deriving a second one that drifts from it by the boot time.
 */
export function getGatewayBootedAtMs(): number {
  return BOOTED_AT_MS;
}

export function getHealthCache(): HealthSummary | null {
  return healthCache;
}

/**
 * The slim health snapshot for the broadcast + connect/hello paths. Null until
 * the first refresh primes it (same lifecycle as getHealthCache).
 */
export function getSlimHealthCache(): SlimHealthSummary | null {
  return slimHealthCache;
}

export function getHealthVersion(): number {
  return healthVersion;
}

export function incrementPresenceVersion(): number {
  presenceVersion += 1;
  return presenceVersion;
}

export function getPresenceVersion(): number {
  return presenceVersion;
}

export function setBroadcastHealthUpdate(fn: ((snap: SlimHealthSummary) => void) | null) {
  broadcastHealthUpdate = fn;
}

export async function refreshGatewayHealthSnapshot(opts?: { probe?: boolean }) {
  if (!healthRefresh) {
    healthRefresh = (async () => {
      const startedAt = Date.now();
      const snap = await getHealthSnapshot({ probe: opts?.probe });
      const snapshotAt = Date.now();
      healthCache = snap;
      // Recompute the slim projection alongside the full cache so the broadcast
      // + hello paths can serve it without re-projecting per send.
      slimHealthCache = toSlimHealth(snap);
      healthVersion += 1;
      if (broadcastHealthUpdate) {
        broadcastHealthUpdate(slimHealthCache);
      }
      // The snapshot's own durationMs covers the channel probe loop, which is
      // awaited network I/O and yields the loop; the rest of the refresh does
      // not, so the remainder is the part a stall is actually made of.
      const probeMs = typeof snap.durationMs === "number" ? snap.durationMs : 0;
      const prepareMs = Math.max(0, snapshotAt - startedAt - probeMs);
      const publishMs = Date.now() - snapshotAt;
      if (prepareMs + publishMs >= HEALTH_REFRESH_SYNC_BUDGET_MS) {
        logHealthState.warn(
          `refresh blocked the loop for ${prepareMs + publishMs}ms (prepare ${prepareMs}ms, publish ${publishMs}ms, probes ${probeMs}ms awaited, agents ${snap.agents?.length ?? 0})`,
        );
      }
      return snap;
    })().finally(() => {
      healthRefresh = null;
    });
  }
  return healthRefresh;
}
