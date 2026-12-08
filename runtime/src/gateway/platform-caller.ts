/**
 * Runtime seam for software callers presenting exchanged platform tokens (D-1126, T-b491e53fd0ad).
 *
 * The hosting operator extension (`player-one-cloud`) registers one checker through
 * `player-one/plugin-sdk/host-apps` (`registerPlatformCallerChecker`). Self-hosted installations
 * register none, so exchanged tokens are refused exactly as before.
 *
 * Three invariants enforced here before and around the checker:
 * 1. Manage calls (admin, approvals, pairing) and any method or HTTP route in no tier are refused
 *    with `manage-is-a-persons` BEFORE the checker is called. The operator write-scope default
 *    never applies to software callers.
 * 2. An unreachable or throwing checker answers `503 access-unavailable` with `Retry-After` /
 *    `retryAfterMs` — never an allow, never a cached yes.
 * 3. Tokens are never logged, echoed in errors, or stored as readable properties on client state.
 */

import { createSubsystemLogger } from "../logging/subsystem.js";
import type {
  PlatformCallerCheckInput,
  PlatformCallerCheckResult,
  PlatformCallerChecker,
  PlatformCallerCheckerRegisterResult,
  PlatformCallerRefusalCode,
  PlatformCallerTier,
} from "../plugins/host-apps-bridge.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  READ_SCOPE,
  WRITE_SCOPE,
  resolveRequiredOperatorScopeForMethod,
  type OperatorScope,
} from "./method-scopes.js";
import { platformTokenDeadlineMs } from "./platform-token.js";
import { ConnectErrorDetailCodes } from "./protocol/connect-error-details.js";
import { ErrorCodes, errorShape, type ErrorShape } from "./protocol/index.js";

const log = createSubsystemLogger("gateway/platform-caller");

export const MANAGE_IS_A_PERSONS_CODE = "manage-is-a-persons" as const;
export const MANAGE_IS_A_PERSONS_MESSAGE =
  "Managing an installation is kept for a person. Software may see and use it, not manage it.";
export const ACCESS_UNAVAILABLE_CODE = "access-unavailable" as const;
export const CHECK_FAILED_CODE = "check-failed" as const;
export const CHECK_FAILED_MESSAGE = "The access check could not be made.";
export const PLATFORM_TOKEN_INVALID_REASON = "platform-token-invalid" as const;
export const PLATFORM_TOKEN_INVALID_MESSAGE = "This platform token isn't valid for this installation.";
export const DEFAULT_UNAVAILABLE_RETRY_AFTER_MS = 5_000;

/** Maximum character length accepted for an actor subject returned by a checker. */
const MAX_ACTOR_CHARS = 256;
/** `setTimeout` caps delays at signed 32-bit ms; longer deadlines re-arm in steps. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** Compact JWS shape (`header.payload.signature`, three non-empty base64url segments). */
const COMPACT_JWT_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

const KNOWN_REFUSAL_CODES: ReadonlySet<string> = new Set<PlatformCallerRefusalCode>([
  "invalid_token",
  "manage-is-a-persons",
  "no-access",
  "view-only",
  "check-failed",
]);

export type RegisteredPlatformCallerChecker = {
  readonly pluginId: string;
  readonly checker: PlatformCallerChecker;
};

type CheckerState = {
  entry: RegisteredPlatformCallerChecker | undefined;
};

const CHECKER_STATE_KEY = Symbol.for("player-one.gateway.platform-caller-checker");

const checkerState = resolveGlobalSingleton<CheckerState>(CHECKER_STATE_KEY, () => ({ entry: undefined }));

/** Register the single active platform caller checker for an already-verified operator extension. */
export function registerPlatformCallerCheckerFor(
  pluginId: string,
  checker: PlatformCallerChecker,
): PlatformCallerCheckerRegisterResult {
  if (!checker || typeof checker !== "object" || typeof checker.check !== "function") {
    return {
      ok: false,
      code: "invalid_params",
      message: "checker must be an object with a check(input) function.",
    };
  }
  if (checkerState.entry) {
    return {
      ok: false,
      code: "already_registered",
      message: `A platform caller checker is already registered by "${checkerState.entry.pluginId}".`,
    };
  }
  const entry: RegisteredPlatformCallerChecker = { pluginId, checker };
  checkerState.entry = entry;
  log.info(`evt=platform-caller-checker-registered plugin=${pluginId}`);
  return {
    ok: true,
    unregister: () => {
      if (checkerState.entry === entry) {
        checkerState.entry = undefined;
        log.info(`evt=platform-caller-checker-unregistered plugin=${pluginId}`);
      }
    },
  };
}

/** The active registered platform caller checker, or `undefined` on self-hosted gateways. */
export function getPlatformCallerChecker(): RegisteredPlatformCallerChecker | undefined {
  return checkerState.entry;
}

/** Clear the process checker singleton. For unit tests only. */
export function clearPlatformCallerCheckerForTest(): void {
  checkerState.entry = undefined;
}

/** True when `token` has the three-segment compact JWS syntax of a platform JWT. */
export function looksLikePlatformJwt(token: string | undefined): token is string {
  return typeof token === "string" && token.length <= 16_384 && COMPACT_JWT_RE.test(token);
}

/**
 * Map a `method-scopes.ts` scope to the platform caller tier, or `null` when software is refused.
 * Never falls back to `write` for unclassified methods or routes.
 */
export function resolvePlatformCallerTier(scope: OperatorScope | undefined): PlatformCallerTier | null {
  if (scope === READ_SCOPE) {
    return "read";
  }
  if (scope === WRITE_SCOPE) {
    return "write";
  }
  return null;
}

export type NormalizedPlatformCallerOutcome =
  | { outcome: "allow"; actor: string; expiresAtMs: number }
  | { outcome: "refuse"; code: PlatformCallerRefusalCode; message: string }
  | { outcome: "unavailable"; retryAfterMs: number; retryAfterSeconds: number; message: string };

function unavailableOutcome(retryAfterMsRaw: unknown, messageRaw?: unknown): NormalizedPlatformCallerOutcome {
  const retryAfterMs =
    typeof retryAfterMsRaw === "number" && Number.isFinite(retryAfterMsRaw) && retryAfterMsRaw > 0
      ? Math.max(1_000, Math.round(retryAfterMsRaw))
      : DEFAULT_UNAVAILABLE_RETRY_AFTER_MS;
  const retryAfterSeconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
  const message =
    typeof messageRaw === "string" && messageRaw.trim().length > 0
      ? messageRaw.trim()
      : `The platform couldn't be asked just now. Try again in ${retryAfterSeconds} seconds.`;
  return { outcome: "unavailable", retryAfterMs, retryAfterSeconds, message };
}

function checkFailedOutcome(reason: string, target: string): NormalizedPlatformCallerOutcome {
  log.error(`evt=platform-caller-check-failed reason=${reason} target=${target}`);
  return { outcome: "refuse", code: CHECK_FAILED_CODE, message: CHECK_FAILED_MESSAGE };
}

function describeInputTarget(input: PlatformCallerCheckInput): string {
  return input.transport === "ws" ? `ws:${input.method}` : `http:${input.route}`;
}

/**
 * Invoke the registered checker for one call and normalize its answer fail-closed.
 * Never caches, never logs the token, and turns unexpected exceptions into retryable `unavailable`.
 */
export async function runPlatformCallerCheck(
  checker: PlatformCallerChecker,
  input: PlatformCallerCheckInput,
): Promise<NormalizedPlatformCallerOutcome> {
  const target = describeInputTarget(input);
  let raw: PlatformCallerCheckResult;
  try {
    raw = await checker.check(input);
  } catch (error) {
    // Log only the error class name so no token or upstream detail can ride on the exception message.
    const name = error instanceof Error ? error.name : "Error";
    log.warn(`evt=platform-caller-checker-threw target=${target} tier=${input.tier} error=${name}`);
    return unavailableOutcome(DEFAULT_UNAVAILABLE_RETRY_AFTER_MS);
  }
  if (!raw || typeof raw !== "object") {
    return checkFailedOutcome("non-object-result", target);
  }
  if (raw.outcome === "allow") {
    const actor = typeof raw.actor === "string" ? raw.actor.trim() : "";
    if (!actor || actor.length > MAX_ACTOR_CHARS) {
      return checkFailedOutcome("invalid-actor", target);
    }
    if (typeof raw.expiresAtMs !== "number" || !Number.isFinite(raw.expiresAtMs) || raw.expiresAtMs <= 0) {
      return checkFailedOutcome("invalid-expiresAtMs", target);
    }
    return { outcome: "allow", actor, expiresAtMs: raw.expiresAtMs };
  }
  if (raw.outcome === "refuse") {
    if (typeof raw.code !== "string" || !KNOWN_REFUSAL_CODES.has(raw.code)) {
      return checkFailedOutcome("unknown-refusal-code", target);
    }
    const code = raw.code as PlatformCallerRefusalCode;
    const message =
      typeof raw.message === "string" && raw.message.trim().length > 0
        ? raw.message.trim()
        : defaultMessageForRefusalCode(code);
    if (code === CHECK_FAILED_CODE) {
      log.error(`evt=platform-caller-check-rejected target=${target} tier=${input.tier}`);
    }
    return { outcome: "refuse", code, message };
  }
  if (raw.outcome === "unavailable") {
    return unavailableOutcome(raw.retryAfterMs, raw.message);
  }
  return checkFailedOutcome("unknown-outcome", target);
}

function defaultMessageForRefusalCode(code: PlatformCallerRefusalCode): string {
  switch (code) {
    case "invalid_token":
      return PLATFORM_TOKEN_INVALID_MESSAGE;
    case "manage-is-a-persons":
      return MANAGE_IS_A_PERSONS_MESSAGE;
    case "no-access":
      return "This software has not been given View on this installation.";
    case "view-only":
      return "This software may see this installation but has not been given Use.";
    case "check-failed":
      return CHECK_FAILED_MESSAGE;
  }
}

export type PlatformCallerHttpError = {
  status: 401 | 403 | 500 | 503;
  code: string;
  type: "authentication_error" | "permission_error" | "api_error" | "service_unavailable";
  message: string;
  retryAfterSeconds?: number;
};

/** Pre-checker HTTP 403 refusal for Manage or unclassified routes. */
export function platformCallerManageHttpError(): PlatformCallerHttpError {
  return {
    status: 403,
    code: MANAGE_IS_A_PERSONS_CODE,
    type: "permission_error",
    message: MANAGE_IS_A_PERSONS_MESSAGE,
  };
}

/** Convert a non-allow checker outcome into the exact HTTP status, headers, and error body. */
export function platformCallerOutcomeToHttpError(
  outcome: Exclude<NormalizedPlatformCallerOutcome, { outcome: "allow" }>,
): PlatformCallerHttpError {
  if (outcome.outcome === "unavailable") {
    return {
      status: 503,
      code: ACCESS_UNAVAILABLE_CODE,
      type: "service_unavailable",
      message: outcome.message,
      retryAfterSeconds: outcome.retryAfterSeconds,
    };
  }
  switch (outcome.code) {
    case "invalid_token":
      return {
        status: 401,
        code: "invalid_token",
        type: "authentication_error",
        message: outcome.message,
      };
    case "manage-is-a-persons":
    case "no-access":
    case "view-only":
      return {
        status: 403,
        code: outcome.code,
        type: "permission_error",
        message: outcome.message,
      };
    case "check-failed":
      return {
        status: 500,
        code: CHECK_FAILED_CODE,
        type: "api_error",
        message: outcome.message,
      };
  }
}

/** Pre-checker WebSocket error shape for Manage or unclassified methods (or non-operator role). */
export function platformCallerManageWsError(): ErrorShape {
  return errorShape(ErrorCodes.INVALID_REQUEST, MANAGE_IS_A_PERSONS_MESSAGE, {
    details: { code: MANAGE_IS_A_PERSONS_CODE, reason: MANAGE_IS_A_PERSONS_CODE },
    retryable: false,
  });
}

/** Convert a non-allow checker outcome into the exact WebSocket connect or method error shape. */
export function platformCallerOutcomeToWsError(
  outcome: Exclude<NormalizedPlatformCallerOutcome, { outcome: "allow" }>,
  phase: "connect" | "method",
): ErrorShape {
  if (outcome.outcome === "unavailable") {
    return errorShape(ErrorCodes.UNAVAILABLE, outcome.message, {
      retryable: true,
      retryAfterMs: outcome.retryAfterMs,
      details: { code: ACCESS_UNAVAILABLE_CODE, reason: ACCESS_UNAVAILABLE_CODE },
    });
  }
  if (outcome.code === "invalid_token") {
    const code = phase === "connect" ? ConnectErrorDetailCodes.PLATFORM_TOKEN_INVALID : PLATFORM_TOKEN_INVALID_REASON;
    return errorShape(ErrorCodes.INVALID_REQUEST, outcome.message, {
      retryable: false,
      details: { code, reason: PLATFORM_TOKEN_INVALID_REASON },
    });
  }
  if (outcome.code === "check-failed") {
    return errorShape(ErrorCodes.UNAVAILABLE, outcome.message, {
      retryable: false,
      details: { code: CHECK_FAILED_CODE, reason: CHECK_FAILED_CODE },
    });
  }
  return errorShape(ErrorCodes.INVALID_REQUEST, outcome.message, {
    retryable: false,
    details: { code: outcome.code, reason: outcome.code },
  });
}

/**
 * Live WebSocket state for a software caller authenticated through the registered checker.
 * The raw token is held strictly inside a closure (never exposed on the object) and wiped on `end()`.
 */
export type PlatformCallerConnection = {
  /** Verified software actor (`act.sub`, e.g. `product:fold` or `instance:<id>`). */
  readonly actor: string;
  /** Token expiry in epoch milliseconds (`exp * 1000`). */
  expiresAtMs(): number;
  /** Re-check this connection's token for one method frame; refuses Manage/no-tier before calling the checker. */
  checkMethod(method: string): Promise<{ ok: true } | { ok: false; error: ErrorShape }>;
  /** Stop the expiry timer and wipe the closed-over token on socket close. */
  end(): void;
};

export function openPlatformCallerConnection(params: {
  actor: string;
  expiresAtMs: number;
  token: string;
  checker: PlatformCallerChecker;
  onExpired: () => void;
  now?: () => number;
}): PlatformCallerConnection {
  const now = params.now ?? Date.now;
  const expiresAtMs = params.expiresAtMs;
  let heldToken = params.token;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let ended = false;

  const checkExpiry = () => {
    timer = undefined;
    if (ended) {
      return;
    }
    if (now() >= platformTokenDeadlineMs(expiresAtMs)) {
      ended = true;
      heldToken = "";
      params.onExpired();
      return;
    }
    arm();
  };

  const arm = () => {
    if (timer) {
      clearTimeout(timer);
    }
    const remainingMs = Math.max(0, platformTokenDeadlineMs(expiresAtMs) - now());
    timer = setTimeout(checkExpiry, Math.min(remainingMs, MAX_TIMER_DELAY_MS));
    timer.unref?.();
  };
  arm();

  return {
    actor: params.actor,
    expiresAtMs: () => expiresAtMs,
    async checkMethod(method: string): Promise<{ ok: true } | { ok: false; error: ErrorShape }> {
      // Rule 1: refuse Manage (admin, approvals, pairing) and unclassified methods BEFORE calling the checker.
      const tier = resolvePlatformCallerTier(resolveRequiredOperatorScopeForMethod(method));
      if (!tier) {
        return { ok: false, error: platformCallerManageWsError() };
      }
      if (ended || !heldToken || now() >= platformTokenDeadlineMs(expiresAtMs)) {
        return {
          ok: false,
          error: errorShape(ErrorCodes.INVALID_REQUEST, PLATFORM_TOKEN_INVALID_MESSAGE, {
            retryable: false,
            details: { code: PLATFORM_TOKEN_INVALID_REASON, reason: PLATFORM_TOKEN_INVALID_REASON },
          }),
        };
      }
      const outcome = await runPlatformCallerCheck(params.checker, {
        token: heldToken,
        transport: "ws",
        method,
        tier,
      });
      if (outcome.outcome === "allow") {
        return { ok: true };
      }
      return { ok: false, error: platformCallerOutcomeToWsError(outcome, "method") };
    },
    end() {
      ended = true;
      heldToken = "";
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
    },
  };
}
