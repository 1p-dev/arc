import { describe, expect, it } from "vitest";
import type { SessionAcpMeta } from "../../config/sessions/types.js";
import { AcpRuntimeError } from "../runtime/errors.js";
import {
  ACP_IDENTITY_RECONCILE_MAX_ATTEMPTS,
  ACP_IDENTITY_RECONCILE_MAX_IDLE_MS,
  classifyAcpIdentityReconcileFailure,
  formatAcpIdentityReconcileSummary,
  isSystemicAcpIdentityReconcileReason,
  resolveAcpIdentityLastActiveAt,
  resolveAcpIdentityReconcileLogLevel,
  resolveAcpIdentityReconcileOutcome,
  type AcpIdentityReconcileSummary,
} from "./identity-reconcile-policy.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 8, 5, 7, 0, 0);

function summary(overrides: Partial<AcpIdentityReconcileSummary> = {}): AcpIdentityReconcileSummary {
  return {
    checked: 0,
    resolved: 0,
    failed: 0,
    unresolved: 0,
    abandoned: 0,
    skipped: 0,
    failures: [],
    pendingByAgent: {},
    ...overrides,
  };
}

function meta(overrides: Partial<SessionAcpMeta> = {}): SessionAcpMeta {
  return {
    backend: "acpx",
    agent: "claude",
    runtimeSessionName: "runtime-1",
    mode: "persistent",
    state: "idle",
    lastActivityAt: NOW,
    ...overrides,
  };
}

describe("classifyAcpIdentityReconcileFailure", () => {
  it("names the backend gate the mai sweep dies at", () => {
    // The acpx backend registers unhealthy and only becomes healthy after its
    // availability probe, which the startup sweep races.
    expect(
      classifyAcpIdentityReconcileFailure(
        new AcpRuntimeError("ACP_BACKEND_UNAVAILABLE", "ACP runtime backend is currently unavailable. Try again."),
      ),
    ).toBe("backend_unavailable");
    expect(
      classifyAcpIdentityReconcileFailure(
        new AcpRuntimeError("ACP_BACKEND_MISSING", 'ACP runtime backend "acpx" is not registered.'),
      ),
    ).toBe("backend_missing");
  });

  it("separates the concurrency guard from the generic init failure it shares a code with", () => {
    expect(
      classifyAcpIdentityReconcileFailure(
        new AcpRuntimeError("ACP_SESSION_INIT_FAILED", "ACP max concurrent sessions reached (4/4)."),
      ),
    ).toBe("session_limit");
    expect(
      classifyAcpIdentityReconcileFailure(
        new AcpRuntimeError("ACP_SESSION_INIT_FAILED", "Could not initialize ACP session runtime."),
      ),
    ).toBe("runtime_init_failed");
  });

  it("names the host-shaped failures from their real messages", () => {
    expect(
      classifyAcpIdentityReconcileFailure(
        new AcpRuntimeError("ACP_TURN_FAILED", "ACP runtime working directory does not exist: /data/gone"),
      ),
    ).toBe("workspace_missing");
    expect(
      classifyAcpIdentityReconcileFailure(
        new Error("ACP agent runtime isolation is unavailable (principal-missing). Plaintext fallback is disabled."),
      ),
    ).toBe("isolation_unavailable");
    expect(
      classifyAcpIdentityReconcileFailure(
        new Error("ACP harness 'codex' canonical OAuth projection failed (no-credential)."),
      ),
    ).toBe("credential_unavailable");
    expect(
      classifyAcpIdentityReconcileFailure(
        new AcpRuntimeError(
          "ACP_SESSION_INIT_FAILED",
          "ACP metadata is missing for agent:claude:acp:1. Recreate this ACP session with /acp spawn.",
        ),
      ),
    ).toBe("session_meta_missing");
    expect(
      classifyAcpIdentityReconcileFailure(
        new AcpRuntimeError("ACP_AGENT_NOT_ACP_CAPABLE", "Agent is not ACP capable."),
      ),
    ).toBe("agent_unavailable");
  });

  it("falls back to a named reason for anything else", () => {
    expect(classifyAcpIdentityReconcileFailure(new Error("socket hang up"))).toBe("runtime_error");
    expect(classifyAcpIdentityReconcileFailure("plain string")).toBe("runtime_error");
  });
});

describe("isSystemicAcpIdentityReconcileReason", () => {
  it("treats the whole-sweep failures as systemic and the session-shaped ones as not", () => {
    expect(isSystemicAcpIdentityReconcileReason("backend_unavailable")).toBe(true);
    expect(isSystemicAcpIdentityReconcileReason("backend_missing")).toBe(true);
    expect(isSystemicAcpIdentityReconcileReason("session_limit")).toBe(true);
    expect(isSystemicAcpIdentityReconcileReason("workspace_missing")).toBe(false);
    expect(isSystemicAcpIdentityReconcileReason("runtime_error")).toBe(false);
  });
});

describe("resolveAcpIdentityLastActiveAt", () => {
  it("takes the most recent of the identity stamp and the session activity stamp", () => {
    expect(
      resolveAcpIdentityLastActiveAt(
        meta({
          lastActivityAt: NOW - 10 * DAY_MS,
          identity: { state: "pending", source: "ensure", lastUpdatedAt: NOW - 3 * DAY_MS },
        }),
      ),
    ).toBe(NOW - 3 * DAY_MS);
  });

  it("reads the raw stamps, so a missing identity stamp does not read as fresh", () => {
    // The identity normaliser substitutes Date.now() for a missing stamp; the
    // idle clock must not inherit that or an ancient session never ages out.
    const withoutStamp = {
      ...meta({ lastActivityAt: NOW - 40 * DAY_MS }),
      identity: { state: "pending", source: "ensure" },
    } as unknown as SessionAcpMeta;
    expect(resolveAcpIdentityLastActiveAt(withoutStamp)).toBe(NOW - 40 * DAY_MS);
  });

  it("answers undefined when the metadata carries no usable stamp at all", () => {
    const stampless = { ...meta(), lastActivityAt: Number.NaN } as SessionAcpMeta;
    expect(resolveAcpIdentityLastActiveAt(stampless)).toBeUndefined();
    expect(resolveAcpIdentityLastActiveAt(undefined)).toBeUndefined();
  });
});

describe("resolveAcpIdentityReconcileOutcome", () => {
  it("counts consecutive failures and keeps the first failure stamp", () => {
    const first = resolveAcpIdentityReconcileOutcome({
      reason: "runtime_init_failed",
      previous: undefined,
      lastActiveAt: NOW,
      now: NOW,
    });
    expect(first.record).toEqual({
      attempts: 1,
      lastReason: "runtime_init_failed",
      lastAttemptAt: NOW,
      firstFailedAt: NOW,
    });
    expect(first.abandonedBy).toBeNull();

    const second = resolveAcpIdentityReconcileOutcome({
      reason: "runtime_error",
      previous: first.record,
      lastActiveAt: NOW,
      now: NOW + 1000,
    });
    expect(second.record.attempts).toBe(2);
    expect(second.record.firstFailedAt).toBe(NOW);
    expect(second.record.lastReason).toBe("runtime_error");
    expect(second.abandonedBy).toBeNull();
  });

  it("gives up after the attempt threshold for a session-shaped reason", () => {
    const outcome = resolveAcpIdentityReconcileOutcome({
      reason: "workspace_missing",
      previous: {
        attempts: ACP_IDENTITY_RECONCILE_MAX_ATTEMPTS - 1,
        lastReason: "workspace_missing",
        lastAttemptAt: NOW - 1000,
        firstFailedAt: NOW - 5000,
      },
      lastActiveAt: NOW,
      now: NOW,
    });
    expect(outcome.abandonedBy).toBe("attempts");
    expect(outcome.record.abandonedAt).toBe(NOW);
  });

  it("never gives up on a live session because the backend was unavailable", () => {
    // The control: same attempt count, same freshness, systemic reason.
    const outcome = resolveAcpIdentityReconcileOutcome({
      reason: "backend_unavailable",
      previous: {
        attempts: ACP_IDENTITY_RECONCILE_MAX_ATTEMPTS + 5,
        lastReason: "backend_unavailable",
        lastAttemptAt: NOW - 1000,
        firstFailedAt: NOW - 5000,
      },
      lastActiveAt: NOW,
      now: NOW,
    });
    expect(outcome.abandonedBy).toBeNull();
    expect(outcome.record.abandonedAt).toBeUndefined();
  });

  it("gives up on an idle identity whatever the reason", () => {
    const outcome = resolveAcpIdentityReconcileOutcome({
      reason: "backend_unavailable",
      previous: undefined,
      lastActiveAt: NOW - ACP_IDENTITY_RECONCILE_MAX_IDLE_MS,
      now: NOW,
    });
    expect(outcome.abandonedBy).toBe("idle");
    expect(outcome.record.abandonedAt).toBe(NOW);
  });

  it("keeps an identity that is idle but not yet past the bound", () => {
    const outcome = resolveAcpIdentityReconcileOutcome({
      reason: "backend_unavailable",
      previous: undefined,
      lastActiveAt: NOW - ACP_IDENTITY_RECONCILE_MAX_IDLE_MS + 1,
      now: NOW,
    });
    expect(outcome.abandonedBy).toBeNull();
  });

  it("cannot age out an identity with no stamp at all", () => {
    const outcome = resolveAcpIdentityReconcileOutcome({
      reason: "backend_unavailable",
      previous: undefined,
      lastActiveAt: undefined,
      now: NOW,
    });
    expect(outcome.abandonedBy).toBeNull();
  });
});

describe("formatAcpIdentityReconcileSummary", () => {
  it("renders the mai boot in one line: counts, agents, oldest date and reasons", () => {
    const line = formatAcpIdentityReconcileSummary({
      rendererVersion: "v1",
      result: summary({
        checked: 11,
        failed: 11,
        abandoned: 11,
        pendingByAgent: { claude: 8, codex: 3 },
        oldestPendingAt: Date.UTC(2026, 5, 30, 12, 0, 0),
        failures: [
          {
            reason: "backend_unavailable",
            count: 11,
            sessionKeys: ["agent:claude:acp:a1", "agent:claude:acp:a2", "agent:codex:acp:c1"],
          },
        ],
      }),
    });
    expect(line).toBe(
      "acp startup identity reconcile (renderer=v1): checked=11 resolved=0 failed=11 unresolved=0 abandoned=11 skipped=0; " +
        "pending by agent: claude=8 codex=3; oldest pending 2026-06-30; " +
        "reasons: backend_unavailable=11 (agent:claude:acp:a1, agent:claude:acp:a2, agent:codex:acp:c1, +8 more)",
    );
  });

  it("names a few keys per reason and counts the rest", () => {
    const line = formatAcpIdentityReconcileSummary({
      rendererVersion: "v1",
      result: summary({
        checked: 2,
        failed: 2,
        failures: [
          { reason: "workspace_missing", count: 1, sessionKeys: ["agent:claude:acp:a1"] },
          { reason: "runtime_error", count: 1, sessionKeys: ["agent:codex:acp:c1"] },
        ],
      }),
    });
    expect(line).toContain("reasons: workspace_missing=1 (agent:claude:acp:a1); runtime_error=1 (agent:codex:acp:c1)");
  });

  it("drops the optional clauses when there is nothing to say", () => {
    const line = formatAcpIdentityReconcileSummary({ rendererVersion: "v1", result: summary({ checked: 0 }) });
    expect(line).toBe(
      "acp startup identity reconcile (renderer=v1): checked=0 resolved=0 failed=0 unresolved=0 abandoned=0 skipped=0",
    );
  });
});

describe("resolveAcpIdentityReconcileLogLevel", () => {
  it("warns while anything is failing and drops to info once the sweep is only skipping", () => {
    expect(resolveAcpIdentityReconcileLogLevel(summary({ checked: 11, failed: 11 }))).toBe("warn");
    expect(resolveAcpIdentityReconcileLogLevel(summary({ checked: 11, abandoned: 11 }))).toBe("warn");
    expect(resolveAcpIdentityReconcileLogLevel(summary({ checked: 1, unresolved: 1 }))).toBe("warn");
    expect(resolveAcpIdentityReconcileLogLevel(summary({ checked: 11, skipped: 11 }))).toBe("info");
    expect(resolveAcpIdentityReconcileLogLevel(summary({ checked: 1, resolved: 1 }))).toBe("info");
  });
});
