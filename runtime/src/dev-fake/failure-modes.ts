// Deterministic failure injection for the dev fake-provider.
//
// Lets a tester provoke each provider failure class on demand so the runtime's
// system-entry classification (rate-limit / overloaded / auth / billing /
// timeout / transport / api-error) can be exercised end to end without a live
// provider. The response bodies are crafted to match Player One's error matchers
// (src/agents/pi-embedded-helpers/failover-matches.ts), so a given mode lands as
// the matching system-entry `type`.
//
// Two FAMILIES of failure. Everything except the `stream-*` modes fails BEFORE
// any output: a complete error response, no tokens generated, nothing burned.
// The `stream-*` modes fail AFTER partial content, which is the shape that
// matters whenever a turn can be interrupted and continued on another model --
// a client has already received text, and no usage block ever arrives. Nothing
// else in this repo can construct that case.
//
// Two triggers, both opt-in (default: never fail):
//   - env PLAYER_ONE_DEV_FAKE_PROVIDER_FAIL_EVERY=N + FAIL_MODE=<mode>: fail every Nth
//     /v1/chat/completions request with <mode> (default mode: rate-limit).
//   - per-request override `?fail=<mode>` (query) or `x-dev-fake-fail: <mode>`
//     (header): always fail THIS request with <mode>, regardless of the counter.
//     Deterministic for a single scripted call.
//
// Pure + exported for unit testing; no node/server imports.

export const FAKE_FAIL_MODES = [
  "rate-limit",
  "overloaded",
  "auth",
  "billing",
  "timeout",
  "transport",
  "server",
  // Mid-stream: partial content first, then failure. See MID_STREAM_FAIL_MODES.
  "stream-error",
  "stream-drop",
] as const;

/**
 * Modes that interrupt a stream AFTER content has been emitted, rather than
 * refusing before it. `stream-error` sends an error frame and ends the stream;
 * `stream-drop` destroys the socket without a word. They exercise different
 * client paths and we do not know which one a given real provider gives us,
 * so both exist.
 *
 * Neither sends a usage block, which is the point: a real provider that dies
 * mid-stream never reaches the final chunk that carries usage.
 *
 * On a NON-streaming request there is nothing to interrupt, so these fall back
 * to an ordinary pre-output error response (see FAIL_RESPONSES).
 */
export const MID_STREAM_FAIL_MODES = ["stream-error", "stream-drop"] as const;

export type MidStreamFailMode = (typeof MID_STREAM_FAIL_MODES)[number];

export function isMidStreamFailMode(value: unknown): value is MidStreamFailMode {
  return typeof value === "string" && (MID_STREAM_FAIL_MODES as readonly string[]).includes(value);
}

/**
 * How many content frames to emit before a mid-stream failure fires. Default 2
 * so there is always real partial output in front of the failure.
 */
export function resolveStreamFailAfterChunks(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.PLAYER_ONE_DEV_FAKE_PROVIDER_STREAM_FAIL_AFTER ?? "").trim();
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 2;
}

export type FakeFailMode = (typeof FAKE_FAIL_MODES)[number];

export interface FakeFailureResponse {
  status: number;
  /** "json" -> body serialized as JSON; "html" -> body written verbatim as text/html. */
  contentType: "json" | "html";
  body: unknown;
}

// Each body embeds the keywords the corresponding Player One matcher keys on, so
// the resulting `String(err)` classifies to the intended system-entry type.
const FAIL_RESPONSES: Record<FakeFailMode, FakeFailureResponse> = {
  "rate-limit": {
    status: 429,
    contentType: "json",
    body: {
      error: {
        type: "rate_limit_error",
        code: "rate_limit_exceeded",
        message: "Rate limit reached: too many requests (429). Please try again later.",
      },
    },
  },
  overloaded: {
    status: 529,
    contentType: "json",
    body: {
      error: {
        type: "overloaded_error",
        message: "Overloaded: the service is temporarily overloaded due to high demand.",
      },
    },
  },
  auth: {
    status: 401,
    contentType: "json",
    body: {
      error: {
        type: "authentication_error",
        message: "Authentication error: invalid API key or insufficient permissions.",
      },
    },
  },
  billing: {
    status: 402,
    contentType: "json",
    body: {
      error: {
        type: "billing_error",
        code: "insufficient_quota",
        message: "Payment required (402): insufficient credits, your credit balance is too low.",
      },
    },
  },
  timeout: {
    status: 503,
    contentType: "json",
    body: {
      error: {
        type: "timeout_error",
        message: "Request timed out: deadline exceeded.",
      },
    },
  },
  transport: {
    status: 503,
    contentType: "html",
    body:
      "<html><head><title>503 Service Temporarily Unavailable</title></head>" +
      "<body><center><h1>503 Service Temporarily Unavailable</h1></center>" +
      "<hr><center>cloudflare</center></body></html>",
  },
  server: {
    status: 500,
    contentType: "json",
    body: { error: { type: "server_error", message: "Internal server error (500)." } },
  },
  // Only reached when a mid-stream mode meets a NON-streaming request: there is
  // no stream to interrupt, so it degrades to an ordinary overload error.
  "stream-error": {
    status: 529,
    contentType: "json",
    body: {
      error: {
        type: "overloaded_error",
        message: "Overloaded: the stream was interrupted (non-streaming request).",
      },
    },
  },
  "stream-drop": {
    status: 529,
    contentType: "json",
    body: {
      error: {
        type: "overloaded_error",
        message: "Overloaded: the connection dropped (non-streaming request).",
      },
    },
  },
};

export function isFakeFailMode(value: unknown): value is FakeFailMode {
  return typeof value === "string" && (FAKE_FAIL_MODES as readonly string[]).includes(value);
}

/** Normalize a requested mode; falls back to "rate-limit" for an absent/invalid value. */
export function resolveFailMode(value: unknown): FakeFailMode {
  return isFakeFailMode(value) ? value : "rate-limit";
}

/**
 * Pick a random failure mode (for `error` / `error random`).
 *
 * Deliberately excludes the mid-stream modes: `error random` has meant "some
 * provider error" in every existing drill, and quietly making it sometimes
 * interrupt a stream instead would change what those drills exercise. A
 * mid-stream failure is a targeted instrument and has to be asked for by name.
 */
export function pickRandomFailMode(rng: () => number = Math.random): FakeFailMode {
  const pool = FAKE_FAIL_MODES.filter((mode) => !isMidStreamFailMode(mode));
  return pool[Math.floor(rng() * pool.length)] ?? "rate-limit";
}

/**
 * Parse an error/fail directive out of a user message. The dev-fake models
 * mirror normally, but generate a provider error on command:
 *   - `error`            -> a RANDOM error type
 *   - `error random`     -> a random error type
 *   - `error <type>`     -> that specific error type (e.g. "error billing")
 *   - `fail <mode>`      -> same, alias kept for the e2e harness
 * Returns "random" for the random cases (the server resolves it), a concrete
 * mode for a recognized type, or undefined to mirror normally (so a typo or
 * ordinary message just echoes). Mirrors the server's `time` / `lorem N` grammar.
 */
export function parseFailDirective(text: string): FakeFailMode | "random" | undefined {
  const t = text.trim().toLowerCase();
  if (t === "error" || t === "error random" || t === "fail random") {
    return "random";
  }
  const match = t.match(/^(?:fail|error)\s+([a-z-]+)$/);
  if (!match) {
    return undefined;
  }
  return isFakeFailMode(match[1]) ? match[1] : undefined;
}

export function failureResponseFor(mode: FakeFailMode): FakeFailureResponse {
  return FAIL_RESPONSES[mode];
}

export interface FailEveryConfig {
  failEvery: number;
  mode: FakeFailMode;
}

/** Read the env-driven fail-every config (failEvery <= 0 means disabled). */
export function readFailEveryConfig(env: NodeJS.ProcessEnv = process.env): FailEveryConfig {
  const raw = (env.PLAYER_ONE_DEV_FAKE_PROVIDER_FAIL_EVERY ?? "").trim();
  const parsed = Number.parseInt(raw, 10);
  const failEvery = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  return { failEvery, mode: resolveFailMode((env.PLAYER_ONE_DEV_FAKE_PROVIDER_FAIL_MODE ?? "").trim()) };
}

/** True when request number `count` (1-based) should fail under a fail-every cadence. */
export function shouldFailEvery(count: number, failEvery: number): boolean {
  return failEvery > 0 && count > 0 && count % failEvery === 0;
}

/**
 * Decide whether a request fails and with which mode. A per-request override
 * (from `?fail=` / header) always wins and fails immediately; otherwise the
 * env fail-every cadence applies. Returns undefined when the request should
 * proceed normally.
 */
export function decideFailure(params: {
  override?: string | null;
  messageDirective?: FakeFailMode | "random";
  count: number;
  config?: FailEveryConfig;
}): FakeFailMode | undefined {
  const override = params.override?.trim();
  if (override) {
    return override === "random" ? pickRandomFailMode() : resolveFailMode(override);
  }
  // In-band `error` / `error <type>` / `fail <mode>` user-message directive.
  if (params.messageDirective) {
    return params.messageDirective === "random" ? pickRandomFailMode() : params.messageDirective;
  }
  const config = params.config ?? readFailEveryConfig();
  return shouldFailEvery(params.count, config.failEvery) ? config.mode : undefined;
}
