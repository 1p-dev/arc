import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { isRunNoticeEndpointActive } from "../run-notice/expiry-job.js";
import { runNoticeUrlDir, sweepRunNoticeUrlFiles, writeRunNoticeUrlFile } from "../run-notice/url-file.js";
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
  recordEndpointRunError,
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

  it("updates lastError for an async run failure without double-counting fires or clobbering a newer fire", () => {
    const e = createEndpoint({ name: "async-hook", kind: "agent_turn", target: {}, source: "agent" });
    recordEndpointFire(e.id, { ok: true }, 1_000);
    recordEndpointRunError({ id: e.id }, "model unavailable", 1_000);
    expect(getEndpointById(e.id)).toMatchObject({ fireCount: 1, lastFiredAt: 1_000, lastError: "model unavailable" });

    // A newer fire succeeds; a late failure for the earlier fire must not overwrite it.
    recordEndpointFire(e.id, { ok: true }, 2_000);
    recordEndpointRunError({ name: "async-hook" }, "stale error", 1_000);
    expect(getEndpointById(e.id)).toMatchObject({ fireCount: 2, lastFiredAt: 2_000, lastError: null });

    recordEndpointRunError({ name: "async-hook" }, "latest error", 2_000);
    expect(getEndpointById(e.id)).toMatchObject({ fireCount: 2, lastError: "latest error" });

    // Revoking and recreating an unfired endpoint with the same name must not inherit an older run's error.
    revokeEndpoint(e.id, "explicit");
    const recreated = createEndpoint({ name: "async-hook", kind: "agent_turn", target: {}, source: "agent" });
    recordEndpointRunError({ name: "async-hook" }, "stale recreated error", 2_000);
    expect(getEndpointById(recreated.id)).toMatchObject({ fireCount: 0, lastFiredAt: null, lastError: null });
    expect(() => recordEndpointRunError({ name: "missing-hook" }, "ignored", 2_000)).not.toThrow();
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

  describe("a run notice's URL file goes when its endpoint does", () => {
    // Each test's registry is a fresh database: files an earlier test left would read as orphans.
    beforeEach(() => fs.rmSync(runNoticeUrlDir(), { recursive: true, force: true }));
    const notice = (sessionKey = "agent:main:main", expiresAt: number | null = Date.now() + 60_000) =>
      createEndpoint({ kind: "session_notice", target: { sessionKey }, source: "agent", oneShot: true, expiresAt });
    const fileFor = (id: string) => writeRunNoticeUrlFile(id, `https://arc.example.com/webhooks/rn_${id.slice(4)}`); // secret-scan-ok: synthetic fixture

    it("is removed when the one post is delivered, and the other notice's stays", () => {
      const spent = notice();
      const kept = notice();
      const spentFile = fileFor(spent.id);
      const keptFile = fileFor(kept.id);
      recordEndpointFire(spent.id, { ok: true });
      expect(fs.existsSync(spentFile)).toBe(false);
      expect(fs.existsSync(keptFile)).toBe(true);
    });

    it("stays when a post failed and the endpoint is still usable", () => {
      const e = notice();
      const file = fileFor(e.id);
      recordEndpointFire(e.id, { ok: false, error: "502" });
      expect(fs.existsSync(file)).toBe(true);
    });

    it("is removed on a revoke and on the cancel of the session's notices, leaving another session's", () => {
      const a = notice();
      const b = notice("agent:main:halted");
      const c = notice("agent:main:other");
      const [fa, fb, fc] = [fileFor(a.id), fileFor(b.id), fileFor(c.id)];
      revokeEndpoint(a.id, "explicit");
      expect(fs.existsSync(fa)).toBe(false);
      revokeSessionNoticeEndpoints("agent:main:halted");
      expect(fs.existsSync(fb)).toBe(false);
      expect(fs.existsSync(fc)).toBe(true);
    });

    it("is swept when its endpoint expired, was revoked behind the registry's back, or is gone", () => {
      const live = notice();
      const expired = notice("agent:main:main", Date.now() - 1);
      const gone = "whk_000000000000000000000000";
      const [fl, fe, fg] = [fileFor(live.id), fileFor(expired.id), fileFor(gone)];
      expect(isRunNoticeEndpointActive(live.id)).toBe(true);
      expect(isRunNoticeEndpointActive(expired.id)).toBe(false);
      expect(isRunNoticeEndpointActive(gone)).toBe(false);
      expect(sweepRunNoticeUrlFiles((id) => isRunNoticeEndpointActive(id))).toBe(2);
      expect(fs.existsSync(fl)).toBe(true);
      expect(fs.existsSync(fe)).toBe(false);
      expect(fs.existsSync(fg)).toBe(false);
    });

    it("never counts another kind of endpoint as a live notice", () => {
      const other = createEndpoint({ kind: "one_shot", target: { runId: "r" }, source: "runtime", oneShot: true });
      expect(isRunNoticeEndpointActive(other.id)).toBe(false);
    });
  });
});
