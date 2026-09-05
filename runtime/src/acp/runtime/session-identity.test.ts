import { describe, expect, it } from "vitest";
import type { SessionAcpIdentity, SessionAcpIdentityReconcile } from "../../config/sessions/types.js";
import {
  applySessionIdentityReconcile,
  isSessionIdentityPending,
  mergeSessionIdentity,
  resolveSessionIdentityFromMeta,
  resolveSessionIdentityReconcile,
} from "./session-identity.js";

const NOW = Date.UTC(2026, 8, 5, 7, 0, 0);
const RECORD: SessionAcpIdentityReconcile = {
  attempts: 2,
  lastReason: "backend_unavailable",
  lastAttemptAt: NOW - 1000,
  firstFailedAt: NOW - 5000,
};

function pending(overrides: Partial<SessionAcpIdentity> = {}): SessionAcpIdentity {
  return {
    state: "pending",
    source: "ensure",
    lastUpdatedAt: NOW - 90 * 24 * 60 * 60 * 1000,
    ...overrides,
  };
}

describe("applySessionIdentityReconcile", () => {
  it("attaches the record without disturbing the identity or its age", () => {
    const identity = pending({ acpxRecordId: "record-1" });
    const next = applySessionIdentityReconcile({ identity, reconcile: RECORD, now: NOW });
    expect(next.state).toBe("pending");
    expect(next.acpxRecordId).toBe("record-1");
    // The idle clock must not be reset by a failed sweep.
    expect(next.lastUpdatedAt).toBe(identity.lastUpdatedAt);
    expect(next.reconcile).toEqual(RECORD);
  });

  it("synthesises a pending identity for legacy metadata that has none", () => {
    const next = applySessionIdentityReconcile({ identity: undefined, reconcile: RECORD, now: NOW });
    expect(next).toEqual({ state: "pending", source: "status", lastUpdatedAt: NOW, reconcile: RECORD });
    expect(isSessionIdentityPending(next)).toBe(true);
  });
});

describe("resolveSessionIdentityReconcile", () => {
  it("round-trips a persisted record through the normaliser", () => {
    const meta = resolveSessionIdentityFromMeta({
      backend: "acpx",
      agent: "claude",
      runtimeSessionName: "runtime-1",
      mode: "persistent",
      state: "idle",
      lastActivityAt: NOW,
      identity: pending({ reconcile: { ...RECORD, abandonedAt: NOW } }),
    });
    expect(resolveSessionIdentityReconcile(meta)).toEqual({ ...RECORD, abandonedAt: NOW });
  });

  it("drops a malformed record rather than reading a half-written one as terminal", () => {
    const broken = pending({
      reconcile: { attempts: 1, lastAttemptAt: NOW } as unknown as SessionAcpIdentityReconcile,
    });
    expect(resolveSessionIdentityReconcile(broken)).toBeUndefined();
  });

  it("ignores the record on an identity that is already resolved", () => {
    const resolved: SessionAcpIdentity = {
      state: "resolved",
      source: "status",
      acpxSessionId: "acpx-1",
      lastUpdatedAt: NOW,
      reconcile: RECORD,
    };
    expect(resolveSessionIdentityReconcile(resolved)).toBeUndefined();
  });
});

describe("mergeSessionIdentity with reconcile bookkeeping", () => {
  it("carries the record while the identity stays pending", () => {
    const merged = mergeSessionIdentity({
      current: pending({ acpxRecordId: "record-1", reconcile: RECORD }),
      incoming: { state: "pending", source: "ensure", acpxRecordId: "record-2", lastUpdatedAt: NOW },
      now: NOW,
    });
    expect(merged?.state).toBe("pending");
    expect(merged?.acpxRecordId).toBe("record-2");
    expect(merged?.reconcile).toEqual(RECORD);
  });

  it("clears the record the moment a real turn resolves the identity", () => {
    const merged = mergeSessionIdentity({
      current: pending({ reconcile: { ...RECORD, abandonedAt: NOW - 500 } }),
      incoming: {
        state: "resolved",
        source: "status",
        acpxSessionId: "acpx-1",
        agentSessionId: "agent-1",
        lastUpdatedAt: NOW,
      },
      now: NOW,
    });
    expect(merged?.state).toBe("resolved");
    expect(merged?.reconcile).toBeUndefined();
  });
});
