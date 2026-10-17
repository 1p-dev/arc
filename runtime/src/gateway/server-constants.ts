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
export const getHandshakeTimeoutMs = () => {
  // User-facing env var (works in all environments); test-only var gated behind VITEST
  const envKey =
    process.env.PLAYER_ONE_HANDSHAKE_TIMEOUT_MS ||
    (process.env.VITEST && process.env.PLAYER_ONE_TEST_HANDSHAKE_TIMEOUT_MS);
  if (envKey) {
    const parsed = Number(envKey);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return DEFAULT_HANDSHAKE_TIMEOUT_MS;
};
// The gateway's maintenance jobs (health refresh, dedupe sweep, orphan index
// sweep and the rest in `server-maintenance.ts`) run on one sequential scheduler,
// `maintenance-scheduler.ts` (#13): one timer, one job at a time, never two in the
// same tick, whatever their periods. Before it, every job owned a `setInterval`
// created in the same tick at boot, so any two coincided at each multiple of the
// LCM of their periods, and the prime periods below (31s, 67s, 71s against the
// 60s refresh) were the workaround that made the coincidences rarer. The periods
// keep those values so that no job's cadence changed with the scheduler; a new
// job no longer needs a period chosen to dodge the others.
//
// The keepalive tick stays on its own timer, outside the scheduler (see
// `server-maintenance.ts` for why). Its period is advertised to clients in the
// hello policy, and the UI derives its dead-connection timeout from it
// (tickIntervalMs * 2), so clients scale themselves and no hardcoded 30s
// assumption breaks.
export const TICK_INTERVAL_MS = 31_000;
export const HEALTH_REFRESH_INTERVAL_MS = 60_000;
// Nothing in the sweep is deadline-sensitive: the dedupe TTL is five minutes, and
// the abort sweep is a backstop for run expiry (the entry already carries a 60s
// grace over the run's own timeout) rather than the thing that enforces it.
export const MAINTENANCE_SWEEP_INTERVAL_MS = 71_000;
// Orphan chat-index sweep. Its own work is bounded to 16 rows of awaited `stat`.
export const ORPHAN_INDEX_SWEEP_INTERVAL_MS = 67_000;
export const DEDUPE_TTL_MS = 5 * 60_000;
export const DEDUPE_MAX = 1000;
