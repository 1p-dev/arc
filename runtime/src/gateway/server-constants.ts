// Keep server maxPayload aligned with runtime client maxPayload so high-res canvas snapshots
// don't get disconnected mid-invoke with "Max payload size exceeded".
export const MAX_PAYLOAD_BYTES = 25 * 1024 * 1024;
export const MAX_BUFFERED_BYTES = 50 * 1024 * 1024; // per-connection send buffer limit (2x max payload)
export const MAX_PREAUTH_PAYLOAD_BYTES = 64 * 1024;

const DEFAULT_MAX_CHAT_HISTORY_MESSAGES_BYTES = 6 * 1024 * 1024; // keep history responses comfortably under client WS limits
let maxChatHistoryMessagesBytes = DEFAULT_MAX_CHAT_HISTORY_MESSAGES_BYTES;

export const getMaxChatHistoryMessagesBytes = () => maxChatHistoryMessagesBytes;

export const __setMaxChatHistoryMessagesBytesForTest = (value?: number) => {
  if (!process.env.VITEST && process.env.NODE_ENV !== "test") {
    return;
  }
  if (value === undefined) {
    maxChatHistoryMessagesBytes = DEFAULT_MAX_CHAT_HISTORY_MESSAGES_BYTES;
    return;
  }
  if (Number.isFinite(value) && value > 0) {
    maxChatHistoryMessagesBytes = value;
  }
};
export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
/**
 * Longer handshake window granted only to direct loopback connections that present
 * the gateway's own auth token on the WebSocket HTTP upgrade request. Outside
 * clients and unauthenticated/wrong-token sockets keep DEFAULT_HANDSHAKE_TIMEOUT_MS.
 */
export const DEFAULT_LOOPBACK_HANDSHAKE_TIMEOUT_MS = 30_000;

function parsePositiveTimeoutMs(raw: string | undefined): number | undefined {
  if (!raw) {
    return undefined;
  }
  const parsed = Number(raw);
  if (Number.isFinite(parsed) && parsed > 0) {
    return parsed;
  }
  return undefined;
}

export const getHandshakeTimeoutMs = () => {
  // User-facing env var (works in all environments); test-only var gated behind VITEST
  const envKey =
    process.env.PLAYER_ONE_HANDSHAKE_TIMEOUT_MS ||
    (process.env.VITEST && process.env.PLAYER_ONE_TEST_HANDSHAKE_TIMEOUT_MS) ||
    undefined;
  return parsePositiveTimeoutMs(envKey) ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
};

export const getLoopbackHandshakeTimeoutMs = () => {
  const loopbackOverride =
    process.env.PLAYER_ONE_LOOPBACK_HANDSHAKE_TIMEOUT_MS ||
    (process.env.VITEST && process.env.PLAYER_ONE_TEST_LOOPBACK_HANDSHAKE_TIMEOUT_MS) ||
    undefined;
  const parsedLoopback = parsePositiveTimeoutMs(loopbackOverride);
  if (parsedLoopback !== undefined) {
    return parsedLoopback;
  }
  const globalOverride =
    process.env.PLAYER_ONE_HANDSHAKE_TIMEOUT_MS ||
    (process.env.VITEST && process.env.PLAYER_ONE_TEST_HANDSHAKE_TIMEOUT_MS) ||
    undefined;
  return parsePositiveTimeoutMs(globalOverride) ?? DEFAULT_LOOPBACK_HANDSHAKE_TIMEOUT_MS;
};
// The gateway's maintenance jobs (health refresh, dedupe sweep, orphan index
// sweep and the rest in `server-maintenance.ts`) run on one sequential scheduler,
// `maintenance-scheduler.ts` (#13): one timer, one job at a time, never two in the
// same tick, whatever their periods. Before it, every job owned a `setInterval`
// created in the same tick at boot, so any two coincided at each multiple of the
// LCM of their periods, and prime periods (67s for the orphan index sweep, 71s
// for the dedupe sweep, against what was then a 60s refresh) were the workaround
// that made the coincidences rarer. The scheduler made that workaround
// unnecessary: both sweeps run every minute and the health refresh every five
// minutes (operator, 2026-10-18), so every fifth minute all three fall due
// together. That is safe: jobs that fall due together run one after another,
// earliest due first and ties in declaration order, each from a fresh timer and
// only once the job before it has finished. A new job needs no period chosen to
// dodge the others.
//
// The keepalive tick stays on its own timer, outside the scheduler (see
// `server-maintenance.ts` for why), and keeps its period. It is advertised to
// clients in the hello policy, and the UI derives its dead-connection timeout
// from it (tickIntervalMs * 2), so clients scale themselves and no hardcoded 30s
// assumption breaks.
export const TICK_INTERVAL_MS = 31_000;
// "Channel health check" (`gateway-health-refresh`): probes every channel
// account and rebuilds the agent and session summaries that clients are sent.
// Every five minutes (operator, 2026-10-18). Every client connect also starts a
// probed refresh (`ws-connection/message-handler.ts`).
//
// It is also how old a cached snapshot the `health` RPC serves without waiting
// (`server-methods/health.ts`), on purpose: the cache is current for as long as
// this job is keeping it warm. A shorter window was tried the same day and
// reverted. The connect's probed refresh is in flight when a new connection's
// first `health` call arrives, and a call that finds the cache too old joins
// it, so past a one-minute window every `1p health`, `1p status --all` and
// `1p gateway status` waited for every channel probe in turn (up to 10s each)
// for four minutes in five, instead of answering at once.
export const HEALTH_REFRESH_INTERVAL_MS = 300_000;
// "Request and reply cleanup" (`gateway-dedupe-sweep`). Nothing in it is
// deadline-sensitive: the dedupe TTL is five minutes, and the abort sweep is a
// backstop for run expiry (the entry already carries a 60s grace over the run's
// own timeout) rather than the thing that enforces it.
export const MAINTENANCE_SWEEP_INTERVAL_MS = 60_000;
// "Chat index cleanup" (`chat-index-orphan-sweep`). Its own work is bounded to 16
// rows of awaited `stat`. It is also how long a history read waits after any
// pass before it starts one of its own (`chat-history-index.ts`); the scheduled
// runs never wait for that.
export const ORPHAN_INDEX_SWEEP_INTERVAL_MS = 60_000;
export const DEDUPE_TTL_MS = 5 * 60_000;
export const DEDUPE_MAX = 1000;
