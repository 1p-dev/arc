import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import {
  createEndpoint,
  deriveEndpointId,
  getEndpointById,
  getEndpointByName,
  getLatestRevokedSessionNoticeByName,
  listActiveEndpointsBySource,
  listEndpoints,
  recordEndpointFire,
  recordEndpointFireByName,
  reconcileEndpoints,
  resolveEndpoint,
  revokeEndpoint,
  revokeSessionNoticeEndpoints,
  setEndpointEnabled,
  upsertEndpoint,
  WebhookEndpointNameInUseError,
} from "./webhook-endpoints.js";

describe("webhook endpoints registry (Plan 04, runtime-owned)", () => {
  beforeEach(() => setOrchestrationDbPathForTests(":memory:"));
  afterEach(() => setOrchestrationDbPathForTests(null));

  it("creates and resolves an active endpoint", () => {
    const a = createEndpoint({
      name: "alerts",
      kind: "notify",
      target: { channel: "telegram", to: "123", messageTemplate: "{{payload.text}}" },
      source: "agent",
      creator: "agent:helpdesk",
    });
    expect(a).toMatchObject({ name: "alerts", kind: "notify", enabled: true, fireCount: 0 });
    expect(a.auth.mode).toBe("path");
    expect(resolveEndpoint("alerts")?.id).toBe(a.id);
  });

  it("mints a path-as-secret name when none is given, with the rn_ prefix for session_notice only", () => {
    const e = createEndpoint({ kind: "one_shot", target: { runId: "r1" }, source: "runtime", oneShot: true });
    expect(e.name.length).toBeGreaterThanOrEqual(20);
    expect(e.name.startsWith("rn_")).toBe(false);

    const notice = createEndpoint({
      kind: "session_notice",
      target: { sessionKey: "agent:main:main" },
      source: "agent",
      oneShot: true,
    });
    expect(notice.name).toMatch(/^rn_[A-Za-z0-9_-]{22}$/);
  });

  it("has no consumer kind: a consumer is a subscription row, and /hooks never served one", () => {
    // The registry listed `consumer` with nothing writing it and the /hooks
    // dispatch answering 400 for it; the in-process consumers (phone lines, the
    // A2A reply poke) are subscription rows the `/webhooks/` ingress serves.
    const consumer = { name: "poke", kind: "consumer", target: {}, source: "runtime" } as const;
    // @ts-expect-error -- not a registry kind
    const input: Parameters<typeof createEndpoint>[0] = consumer;
    expect(input.kind).toBe("consumer");
  });

  it("rejects a second active row with the same name", () => {
    createEndpoint({ name: "dup", kind: "notify", target: {}, source: "agent" });
    expect(() => createEndpoint({ name: "dup", kind: "notify", target: {}, source: "agent" })).toThrow(
      WebhookEndpointNameInUseError,
    );
  });

  it("records fires best-effort and revokes a one-shot after success", () => {
    const a = createEndpoint({ name: "f", kind: "notify", target: {}, source: "agent" });
    recordEndpointFire(a.id, { ok: false, error: "boom" });
    expect(getEndpointById(a.id)).toMatchObject({ fireCount: 1, lastError: "boom" });
    recordEndpointFire(a.id, { ok: true });
    expect(getEndpointById(a.id)).toMatchObject({ fireCount: 2, lastError: null, revokedAt: null });

    const os = createEndpoint({ name: "os", kind: "one_shot", target: {}, source: "runtime", oneShot: true });
    recordEndpointFire(os.id, { ok: true });
    expect(getEndpointById(os.id)?.revokedReason).toBe("one_shot_fired");
    expect(resolveEndpoint("os")).toBeNull();
  });

  it("records a fire by name on a disabled row; no-ops an unknown name", () => {
    const e = createEndpoint({ name: "fbn", kind: "notify", target: {}, source: "config" });
    setEndpointEnabled(e.id, false);
    recordEndpointFireByName("fbn", { ok: false, error: "x" });
    expect(getEndpointByName("fbn")).toMatchObject({ fireCount: 1, lastError: "x" });
    expect(() => recordEndpointFireByName("nope", { ok: true })).not.toThrow();
  });

  it("upsert preserves the enabled override and reactivates a config-removed row", () => {
    const id = deriveEndpointId("config", "deploy");
    expect(deriveEndpointId("config", "deploy")).toBe(id);
    upsertEndpoint({ id, name: "deploy", kind: "notify", target: { channel: "slack", to: "ops" }, source: "config" });
    expect(setEndpointEnabled(id, false)).toBe(true);
    expect(resolveEndpoint("deploy")).toBeNull();
    upsertEndpoint({ id, name: "deploy", kind: "notify", target: { channel: "slack", to: "ops2" }, source: "config" });
    expect(getEndpointById(id)).toMatchObject({ enabled: false, target: { channel: "slack", to: "ops2" } });
    setEndpointEnabled(id, true);
    revokeEndpoint(id, "config_removed");
    expect(getEndpointById(id)?.revokedAt).not.toBeNull();
    upsertEndpoint({ id, name: "deploy", kind: "notify", target: {}, source: "config" });
    expect(getEndpointById(id)?.revokedAt).toBeNull();
  });

  it("frees the name for reuse once the prior holder is revoked", () => {
    const a = createEndpoint({ name: "reuse", kind: "notify", target: {}, source: "agent" });
    revokeEndpoint(a.id, "explicit");
    const b = createEndpoint({ name: "reuse", kind: "notify", target: {}, source: "agent" });
    expect(b.id).not.toBe(a.id);
    expect(resolveEndpoint("reuse")?.id).toBe(b.id);
  });

  describe("reconcileEndpoints (config sync)", () => {
    const spec = (key: string, target: Record<string, unknown> = {}) => ({
      key,
      name: key,
      kind: "notify" as const,
      target,
      creator: "operator",
    });

    it("upserts the set, refreshes targets, and revokes vanished rows", () => {
      expect(reconcileEndpoints("config", [spec("a"), spec("b")])).toMatchObject({ upserted: 2, revoked: 0 });
      const r = reconcileEndpoints("config", [spec("a", { channel: "slack", to: "ops" })]);
      expect(r.revoked).toBe(1);
      const rows = listActiveEndpointsBySource("config");
      expect(rows).toHaveLength(1);
      expect(rows[0]?.target).toEqual({ channel: "slack", to: "ops" });
    });

    it("preserves an operator enabled override across reconcile", () => {
      reconcileEndpoints("config", [spec("a")]);
      setEndpointEnabled(deriveEndpointId("config", "a"), false);
      reconcileEndpoints("config", [spec("a", { v: 2 })]);
      expect(getEndpointById(deriveEndpointId("config", "a"))?.enabled).toBe(false);
    });

    it("does not mass-revoke when revokeMissing is false", () => {
      reconcileEndpoints("config", [spec("a"), spec("b")]);
      expect(reconcileEndpoints("config", [], { revokeMissing: false }).revoked).toBe(0);
      expect(listActiveEndpointsBySource("config")).toHaveLength(2);
    });

    it("lists active rows and excludes revoked", () => {
      createEndpoint({ name: "n1", kind: "notify", target: {}, source: "agent" });
      const gone = createEndpoint({ name: "gone", kind: "notify", target: {}, source: "agent" });
      revokeEndpoint(gone.id, "explicit");
      const all = listEndpoints();
      expect(all.every((e) => e.revokedAt === null)).toBe(true);
      expect(all.find((e) => e.name === "gone")).toBeUndefined();
    });
  });

  it("revokes only active session_notice endpoints for the matching session and finds the revoked row by name", () => {
    const a1 = createEndpoint({
      kind: "session_notice",
      target: { sessionKey: "agent:main:subagent:worker-1" },
      source: "agent",
      oneShot: true,
    });
    const a2 = createEndpoint({
      kind: "session_notice",
      target: { sessionKey: "agent:main:subagent:WORKER-1" },
      source: "agent",
      oneShot: true,
    });
    const other = createEndpoint({
      kind: "session_notice",
      target: { sessionKey: "agent:main:subagent:worker-2" },
      source: "agent",
      oneShot: true,
    });
    const notify = createEndpoint({
      name: "non-notice",
      kind: "notify",
      target: { sessionKey: "agent:main:subagent:worker-1" },
      source: "agent",
    });

    expect(revokeSessionNoticeEndpoints("agent:main:subagent:worker-1", "run_terminated", 12_345)).toBe(2);
    expect(getEndpointById(a1.id)).toMatchObject({ revokedReason: "run_terminated", revokedAt: 12_345 });
    expect(getEndpointById(a2.id)).toMatchObject({ revokedReason: "run_terminated", revokedAt: 12_345 });
    expect(getEndpointById(other.id)?.revokedAt).toBeNull();
    expect(getEndpointById(notify.id)?.revokedAt).toBeNull();
    expect(revokeSessionNoticeEndpoints("agent:main:subagent:worker-1", "run_terminated", 12_346)).toBe(0);
    expect(getLatestRevokedSessionNoticeByName(a1.name)).toMatchObject({
      id: a1.id,
      revokedReason: "run_terminated",
    });
    expect(getLatestRevokedSessionNoticeByName(other.name)).toBeNull();
  });
});
