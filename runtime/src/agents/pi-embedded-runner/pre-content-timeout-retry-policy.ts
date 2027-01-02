import type { AssistantMessage, AssistantMessageEvent } from "@earendil-works/pi-ai";
import type { BackoffPolicy } from "../../infra/backoff.js";
import { extractLeadingHttpStatus } from "../../shared/assistant-error-format.js";
import { describeFailoverError } from "../failover-error.js";
import {
  classifyFailoverReason,
  isAbortStopMessage,
  isLikelyContextOverflowError,
  isTransientHttpError,
} from "../pi-embedded-helpers/errors.js";
import { isTransientNetworkOrStreamDropMessage } from "../pi-embedded-helpers/failover-matches.js";
import { isProviderStallGuardErrorMessage } from "./provider-first-content-timeout.js";

/**
 * Policy and classification for bounded pre-content upstream timeout retries
 * (e.g., HTTP 408 "Request timed out." after ~10s before any output).
 */
export const DEFAULT_FAST_UPSTREAM_TIMEOUT_MAX_RETRIES = 2;
export const DEFAULT_FAST_UPSTREAM_TIMEOUT_MAX_ELAPSED_MS = 60_000;

export const FAST_UPSTREAM_TIMEOUT_BACKOFF_POLICY: BackoffPolicy = {
  initialMs: 500,
  maxMs: 2_000,
  factor: 2,
  jitter: 0.2,
};

const HTTP_408_MARKER_RE = /\bhttp\s*408\b|\(408\)\s*:|["']?(?:status|statusCode|code)["']?\s*[:=]\s*408\b/i;
const EMBEDDED_HTTP_STATUS_RE = /\bhttp\s*(\d{3})\b|\((\d{3})\)\s*:/i;
const FAST_UPSTREAM_TIMEOUT_PHRASE_RE =
  /\b(?:request\s+timed?\s*out|request\s+timeout|timed?\s*out|deadline\s+exceeded)\b/i;

export type RetryBudgetSettingsManagerLike = {
  getRetrySettings?: () => { enabled?: boolean; maxRetries?: number };
  applyOverrides?: (overrides: { retry: { maxRetries?: number } }) => void;
};

export type RetryBudgetLifecycleSessionLike = {
  subscribe?: (listener: (event: { type?: string }) => void) => (() => void) | void;
};

export type AttemptRetryBudgetCoordinator = {
  readonly maxFastTimeoutRetries: number;
  /**
   * Temporarily suppress Pi's in-memory `AgentSession` auto-retry for the
   * current failing call only (after fast-timeout exhaustion or a mid-stream
   * fast timeout in that same call). Never called on recovered calls or other
   * error classes.
   */
  suppressPiRetryForCurrentCall: () => void;
  /**
   * Restore Pi's original in-memory `retry.maxRetries` immediately once the
   * suppressed failing call has handed off (before compaction, branch
   * summaries, or any subsequent provider call).
   */
  restore: () => void;
};

/**
 * Coordinates the fast pre-content timeout wrapper with Pi's in-memory
 * `AgentSession` retry budget so retries stay strictly bounded for the failing
 * call without reducing retries for later 429/503 calls, compaction, or branch
 * summaries.
 *
 * `settingsManager.applyOverrides` is only called when a failing call needs
 * Pi's retry suppressed (`suppressPiRetryForCurrentCall`) and then restored
 * (`restore`); calls that succeed (including after a wrapper retry) and
 * non-timeout errors never touch Pi's retry settings.
 */
export function createAttemptRetryBudgetCoordinator(
  settingsManager: RetryBudgetSettingsManagerLike | undefined,
  maxFastTimeoutRetriesCap: number = DEFAULT_FAST_UPSTREAM_TIMEOUT_MAX_RETRIES,
): AttemptRetryBudgetCoordinator {
  const cap = Math.max(0, Math.floor(maxFastTimeoutRetriesCap));
  const rawSettings =
    typeof settingsManager?.getRetrySettings === "function" ? settingsManager.getRetrySettings() : undefined;
  const retryEnabled = rawSettings?.enabled !== false;
  const configuredMaxRetries =
    typeof rawSettings?.maxRetries === "number" && Number.isFinite(rawSettings.maxRetries)
      ? Math.max(0, Math.floor(rawSettings.maxRetries))
      : cap;
  const maxFastTimeoutRetries = retryEnabled ? Math.min(cap, configuredMaxRetries) : 0;

  let savedMaxRetries: number | undefined;

  return {
    maxFastTimeoutRetries,
    suppressPiRetryForCurrentCall: () => {
      if (typeof settingsManager?.applyOverrides !== "function") {
        return;
      }
      if (savedMaxRetries === undefined) {
        const current =
          typeof settingsManager.getRetrySettings === "function" ? settingsManager.getRetrySettings() : undefined;
        if (current?.enabled === false) {
          return;
        }
        const currentMax =
          typeof current?.maxRetries === "number" && Number.isFinite(current.maxRetries)
            ? Math.max(0, Math.floor(current.maxRetries))
            : configuredMaxRetries;
        if (currentMax === 0) {
          return;
        }
        savedMaxRetries = currentMax;
      }
      settingsManager.applyOverrides({ retry: { maxRetries: 0 } });
    },
    restore: () => {
      if (savedMaxRetries === undefined) {
        return;
      }
      const toRestore = savedMaxRetries;
      savedMaxRetries = undefined;
      if (typeof settingsManager?.applyOverrides === "function") {
        settingsManager.applyOverrides({ retry: { maxRetries: toRestore } });
      }
    },
  };
}

/**
 * Restores a suppressed Pi retry budget on session lifecycle boundaries that
 * run immediately after `_prepareRetry` declines a retry: before Pi's
 * auto-compaction reads `getRetrySettings()` (`compaction_start`) and as soon
 * as the agent run settles (`agent_settled`).
 */
export function attachRetryBudgetRestore(
  session: RetryBudgetLifecycleSessionLike | undefined,
  coordinator: Pick<AttemptRetryBudgetCoordinator, "restore">,
): () => void {
  if (typeof session?.subscribe !== "function") {
    return () => {};
  }
  const unsubscribe = session.subscribe((event) => {
    if (event?.type === "compaction_start" || event?.type === "agent_settled") {
      coordinator.restore();
    }
  });
  return typeof unsubscribe === "function" ? unsubscribe : () => {};
}

function readHttpStatusFromText(raw: string): number | undefined {
  const leading = extractLeadingHttpStatus(raw.trim());
  if (leading) {
    return leading.code;
  }
  const embedded = EMBEDDED_HTTP_STATUS_RE.exec(raw);
  const digits = embedded?.[1] ?? embedded?.[2];
  if (!digits) {
    return undefined;
  }
  const parsed = Number(digits);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function isHttp408TimeoutMessage(raw: string | undefined): boolean {
  if (!raw) {
    return false;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return false;
  }
  return extractLeadingHttpStatus(trimmed)?.code === 408 || HTTP_408_MARKER_RE.test(trimmed);
}

/**
 * Narrow classifier for fast upstream pre-output timeouts: HTTP 408 and
 * explicit request-timeout wording within `maxElapsedMs`.
 *
 * Explicitly excludes both long stall guards (180s first-content and 5-minute
 * mid-stream silence), aborts, context overflows, transient 5xx/499 HTTP codes,
 * generic network/socket resets, and every non-timeout failover class.
 */
export function isFastUpstreamTimeoutError(params: {
  error?: unknown;
  message?: string;
  elapsedMs: number;
  maxElapsedMs?: number;
}): boolean {
  const maxElapsedMs = params.maxElapsedMs ?? DEFAULT_FAST_UPSTREAM_TIMEOUT_MAX_ELAPSED_MS;
  const elapsedMs = Number.isFinite(params.elapsedMs) ? Math.max(0, params.elapsedMs) : 0;
  if (maxElapsedMs > 0 && elapsedMs > maxElapsedMs) {
    return false;
  }

  const described = params.error !== undefined ? describeFailoverError(params.error) : undefined;
  const message = (params.message ?? described?.message ?? "").trim();

  if (isProviderStallGuardErrorMessage(message)) {
    return false;
  }
  if (message && (isAbortStopMessage(message) || isLikelyContextOverflowError(message))) {
    return false;
  }
  if (params.error instanceof Error && params.error.name === "AbortError") {
    return false;
  }
  if (described?.reason && described.reason !== "timeout") {
    return false;
  }

  const status = described?.status ?? (message ? readHttpStatusFromText(message) : undefined);
  if (status !== undefined) {
    if (status !== 408) {
      return false;
    }
    if (message) {
      const classified = classifyFailoverReason(message);
      if (classified !== null && classified !== "timeout") {
        return false;
      }
    }
    return true;
  }

  if (params.error instanceof Error && params.error.name === "TimeoutError") {
    return true;
  }

  if (!message || isTransientHttpError(message)) {
    return false;
  }
  const classified = classifyFailoverReason(message);
  if (classified !== null && classified !== "timeout") {
    return false;
  }
  return isHttp408TimeoutMessage(message) || FAST_UPSTREAM_TIMEOUT_PHRASE_RE.test(message);
}

/**
 * Matches fast pre-output transient transport/network drops (e.g., Anthropic SDK
 * `"Connection error."`, `ECONNRESET`, `socket hang up`, premature stream end)
 * within `maxElapsedMs` that have no HTTP status code and are NOT long stall
 * guards or aborts. Used alongside `isFastUpstreamTimeoutError` so
 * `continueAgentRun` turns (`resumeFailedTurn` / `inputSystemEntry`, which
 * bypass Pi's auto-retry) still retry healthy accounts before failing over to
 * another account or model.
 */
export function isPreContentTransientNetworkError(params: {
  error?: unknown;
  message?: string;
  elapsedMs: number;
  maxElapsedMs?: number;
}): boolean {
  const maxElapsedMs = params.maxElapsedMs ?? DEFAULT_FAST_UPSTREAM_TIMEOUT_MAX_ELAPSED_MS;
  const elapsedMs = Number.isFinite(params.elapsedMs) ? Math.max(0, params.elapsedMs) : 0;
  if (maxElapsedMs > 0 && elapsedMs > maxElapsedMs) {
    return false;
  }
  const described = params.error !== undefined ? describeFailoverError(params.error) : undefined;
  const message = (params.message ?? described?.message ?? "").trim();
  if (!message || isProviderStallGuardErrorMessage(message)) {
    return false;
  }
  if (isAbortStopMessage(message) || isLikelyContextOverflowError(message)) {
    return false;
  }
  if (params.error instanceof Error && params.error.name === "AbortError") {
    return false;
  }
  if (described?.reason && described.reason !== "timeout") {
    return false;
  }
  const status = described?.status ?? readHttpStatusFromText(message);
  if (status !== undefined) {
    return false;
  }
  if (isTransientHttpError(message)) {
    return false;
  }
  const classified = classifyFailoverReason(message);
  if (classified !== null && classified !== "timeout") {
    return false;
  }
  return isTransientNetworkOrStreamDropMessage(message);
}

export function assistantMessageHasVisibleOutputOrToolCall(message: AssistantMessage | undefined): boolean {
  return Boolean(
    message?.content?.some(
      (block) =>
        Boolean(block && typeof block === "object") &&
        (block.type === "toolCall" || (block.type === "text" && block.text.length > 0)),
    ),
  );
}

export function assistantMessageHasOutputOrToolCall(message: AssistantMessage | undefined): boolean {
  if (!message || !Array.isArray(message.content)) {
    return false;
  }
  for (const block of message.content) {
    if (!block || typeof block !== "object") {
      continue;
    }
    if (block.type === "toolCall") {
      return true;
    }
    if (block.type === "text" && block.text.length > 0) {
      return true;
    }
    if (block.type === "thinking" && block.thinking.length > 0) {
      return true;
    }
  }
  return false;
}

export function eventEmitsOutputOrToolCall(event: AssistantMessageEvent): boolean {
  switch (event.type) {
    case "text_delta":
    case "thinking_delta":
      return event.delta.length > 0;
    case "text_end":
    case "thinking_end":
      return event.content.length > 0;
    case "toolcall_start":
    case "toolcall_delta":
    case "toolcall_end":
      return true;
    case "done":
      return assistantMessageHasOutputOrToolCall(event.message);
    case "error":
      return assistantMessageHasOutputOrToolCall(event.error);
    case "start":
    case "text_start":
    case "thinking_start":
      return false;
  }
}
