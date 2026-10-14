/**
 * Characterisation pins for the webhook registration store (chunk 17, series
 * 17b). The module had NO test naming any of its twelve exports.
 *
 * It is the thing that mints a publicly reachable URL and decides, on every
 * inbound request, whether that URL is still allowed to resume a flow run. The
 * path segment IS the secret today (`signingSecret` is null for one-shot
 * hooks), so the entropy of the minted name, the expiry cap and the three ways
 * a row stops being active are all security surface, not bookkeeping.
 *
 * The subject is `runtime/src/flowdown/ingress/webhook-registry.ts`; plugin
 * modules reach it through the `player-one/plugin-sdk/player-one-flowdown` seam.
 */

import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { closeOrchestrationDb as closeDb, getOrchestrationDb as getDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import {
  __testing,
  findExpiredWebhooks,
  listActiveWebhooks,
  lookupActiveWebhook,
  recordWebhookDelivery,
  registerWebhook,
  revokeWebhook,
  revokeWebhooksForRun,
  type RegisterWebhookSuccess,
} from "../../runtime/src/flowdown/ingress/webhook-registry.js";

const ENV_KEY = "PLAYER_ONE_PUBLIC_URL";
let tmpDb: string;
let previousUrl: string | undefined;

beforeEach(() => {
  const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "webhook-store-"));
  tmpDb = nodePath.join(dir, "test.db");
  setDbPathForTests(tmpDb);
  previousUrl = process.env[ENV_KEY];
  process.env[ENV_KEY] = "https://gw.example";
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  if (previousUrl === undefined) delete process.env[ENV_KEY];
  else process.env[ENV_KEY] = previousUrl;
  try {
    nodeFs.rmSync(nodePath.dirname(tmpDb), { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

function ok(overrides: Parameters<typeof registerWebhook>[0] | Record<string, unknown> = {}) {
  const result = registerWebhook({
    runId: "run_1",
    correlationId: "cid_1",
    expiryMs: 60_000,
    ...(overrides as Record<string, unknown>),
  } as Parameters<typeof registerWebhook>[0]);
  expect(result.ok, JSON.stringify(result)).toBe(true);
  return result as RegisterWebhookSuccess;
}

describe("registerWebhook refuses before it writes", () => {
  it("reports feature_unavailable with the feature named when no public URL is set", () => {
    delete process.env[ENV_KEY];
    const result = registerWebhook({ runId: "run_1", correlationId: "cid_1", expiryMs: 60_000 });
    expect(result).toMatchObject({ ok: false, error: "feature_unavailable", feature: "webhooks" });
    expect((result as { reason: string }).reason).toContain("PLAYER_ONE_PUBLIC_URL");
    // The gate is BEFORE the insert: nothing may be written.
    expect(getDb().prepare("SELECT COUNT(*) AS n FROM webhook_registrations").get()).toMatchObject({
      n: 0,
    });
    // Control that the same call writes when the gate opens.
    process.env[ENV_KEY] = "https://gw.example";
    ok();
    expect(getDb().prepare("SELECT COUNT(*) AS n FROM webhook_registrations").get()).toMatchObject({
      n: 1,
    });
  });

  it("requires runId and correlationId", () => {
    expect(registerWebhook({ runId: "", correlationId: "c", expiryMs: 60_000 })).toMatchObject({
      ok: false,
      error: "invalid_input",
      reason: "runId is required",
    });
    expect(registerWebhook({ runId: "r", correlationId: "", expiryMs: 60_000 })).toMatchObject({
      ok: false,
      error: "invalid_input",
      reason: "correlationId is required",
    });
  });

  it("requires an expiry of at least a second, and floors what it is given", () => {
    for (const expiryMs of [0, 999, Number.NaN, Number.POSITIVE_INFINITY, -5]) {
      expect(registerWebhook({ runId: "r", correlationId: "c", expiryMs })).toMatchObject({
        ok: false,
        error: "invalid_input",
      });
    }
    expect(ok({ expiryMs: 1_000.9 }).expiresAt).toBeLessThanOrEqual(Date.now() + 1_000);
  });

  it("refuses an operator-supplied name: persistent hooks are not implemented", () => {
    // The name is the secret for one-shot hooks, so a caller-chosen one would
    // be a guessable URL. This branch is the only thing preventing that.
    expect(
      registerWebhook({ runId: "r", correlationId: "c", expiryMs: 60_000, name: "my-hook" }),
    ).toMatchObject({ ok: false, error: "invalid_input" });
  });
});

describe("registerWebhook writes a one-shot row", () => {
  it("mints a 22-character base64url name and returns it under the /webhooks/ prefix", () => {
    const result = ok();
    expect(result.name).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(result.url).toBe(`https://gw.example/webhooks/${result.name}`);
    expect(__testing.WEBHOOK_PATH_PREFIX).toBe("/webhooks/");
  });

  it("mints a different name every time", () => {
    const names = new Set(Array.from({ length: 25 }, () => __testing.mintName()));
    expect(names.size).toBe(25);
  });

  it("caps the expiry at 24 hours", () => {
    const before = Date.now();
    const result = ok({ expiryMs: 7 * 24 * 60 * 60 * 1000 });
    expect(result.expiresAt).toBeLessThanOrEqual(before + 24 * 60 * 60 * 1000 + 50);
    expect(result.expiresAt).toBeGreaterThan(before + 23 * 60 * 60 * 1000);
  });

  it("defaults the body limits and the allowlists the ingress enforces", () => {
    const row = lookupActiveWebhook(ok().name)!;
    expect(row).toMatchObject({
      oneShot: 1,
      signingSecret: null,
      contentTypes: [],
      maxBytes: 1_000_000,
      ipAllowlist: null,
      fireCount: 0,
      revokedAt: null,
      lastFiredAt: null,
    });
  });

  it("treats an empty ipAllowlist as 'any', not as 'none'", () => {
    // A misread here would lock every caller out, or let every caller in.
    expect(lookupActiveWebhook(ok({ ipAllowlist: [] }).name)!.ipAllowlist).toBeNull();
    expect(lookupActiveWebhook(ok({ ipAllowlist: ["10.0.0.0/8"] }).name)!.ipAllowlist).toEqual([
      "10.0.0.0/8",
    ]);
  });

  it("ignores a non-positive maxBytes rather than storing it", () => {
    expect(lookupActiveWebhook(ok({ maxBytes: 0 }).name)!.maxBytes).toBe(1_000_000);
    expect(lookupActiveWebhook(ok({ maxBytes: -1 }).name)!.maxBytes).toBe(1_000_000);
    expect(lookupActiveWebhook(ok({ maxBytes: 2_048.7 }).name)!.maxBytes).toBe(2_048);
  });
});

describe("a registration stops being active in exactly three ways", () => {
  it("is not found by name", () => {
    expect(lookupActiveWebhook("nope")).toBeNull();
  });

  it("is revoked", () => {
    const { name } = ok();
    expect(lookupActiveWebhook(name)).not.toBeNull();
    expect(revokeWebhook(name, "one_shot_fired")).toBe(true);
    expect(lookupActiveWebhook(name)).toBeNull();
    // Idempotent: a second revoke changes nothing and says so.
    expect(revokeWebhook(name, "explicit")).toBe(false);
  });

  it("is expired, at the boundary rather than after it", () => {
    const { name, expiresAt } = ok({ expiryMs: 60_000 });
    expect(lookupActiveWebhook(name, expiresAt - 1)).not.toBeNull();
    expect(lookupActiveWebhook(name, expiresAt)).toBeNull();
    expect(lookupActiveWebhook(name, expiresAt + 1)).toBeNull();
  });
});

describe("counters and sweeps", () => {
  it("recordWebhookDelivery bumps the count and the timestamp", () => {
    const { name } = ok();
    recordWebhookDelivery(name, 1_000);
    recordWebhookDelivery(name, 2_000);
    const row = lookupActiveWebhook(name)!;
    expect(row.fireCount).toBe(2);
    expect(row.lastFiredAt).toBe(2_000);
  });

  it("recordWebhookDelivery on a revoked row still counts, because delivery happens first", () => {
    // The ingress records the delivery and THEN revokes a one-shot hook; this
    // pins that the counter is not silently conditional on being active.
    const { name } = ok();
    revokeWebhook(name, "one_shot_fired");
    recordWebhookDelivery(name, 3_000);
    const raw = getDb()
      .prepare("SELECT fireCount, lastFiredAt FROM webhook_registrations WHERE name = ?")
      .get(name);
    expect(raw).toMatchObject({ fireCount: 1, lastFiredAt: 3_000 });
  });

  it("listActiveWebhooks hides revoked rows always and expired rows by default", () => {
    const live = ok({ expiryMs: 60_000 });
    const revoked = ok({ expiryMs: 60_000 });
    revokeWebhook(revoked.name, "explicit");
    const expired = ok({ expiryMs: 1_000 });
    getDb()
      .prepare("UPDATE webhook_registrations SET expiresAt = ? WHERE name = ?")
      .run(Date.now() - 1, expired.name);

    expect(listActiveWebhooks().map((row) => row.name)).toEqual([live.name]);
    const withExpired = listActiveWebhooks({ includeExpired: true }).map((row) => row.name);
    expect(withExpired).toContain(expired.name);
    expect(withExpired).not.toContain(revoked.name);
  });

  it("listActiveWebhooks clamps its limit to [1, 1000]", () => {
    ok();
    ok();
    ok();
    expect(listActiveWebhooks({ limit: 2 })).toHaveLength(2);
    expect(listActiveWebhooks({ limit: 0 })).toHaveLength(1);
    expect(listActiveWebhooks({ limit: -10 })).toHaveLength(1);
    expect(listActiveWebhooks({ limit: 10_000 })).toHaveLength(3);
  });

  it("findExpiredWebhooks returns only what the sweep should revoke", () => {
    const expired = ok({ expiryMs: 1_000 });
    const alsoExpired = ok({ expiryMs: 1_000 });
    const live = ok({ expiryMs: 60_000 });
    getDb()
      .prepare("UPDATE webhook_registrations SET expiresAt = ? WHERE name IN (?, ?)")
      .run(Date.now() - 1, expired.name, alsoExpired.name);
    revokeWebhook(alsoExpired.name, "explicit");

    const due = findExpiredWebhooks().map((row) => row.name);
    expect(due).toEqual([expired.name]);
    expect(due).not.toContain(live.name);
    expect(findExpiredWebhooks(Date.now(), 0)).toEqual([]);
  });

  it("revokeWebhooksForRun revokes that run's active rows and counts them", () => {
    const first = ok({ runId: "run_a" });
    const second = ok({ runId: "run_a" });
    const other = ok({ runId: "run_b" });
    revokeWebhook(second.name, "explicit");

    expect(revokeWebhooksForRun("run_a", 9_000)).toBe(1);
    expect(lookupActiveWebhook(first.name)).toBeNull();
    expect(lookupActiveWebhook(other.name)).not.toBeNull();
    expect(
      getDb()
        .prepare("SELECT revokedReason, revokedAt FROM webhook_registrations WHERE name = ?")
        .get(first.name),
    ).toMatchObject({ revokedReason: "run_terminated", revokedAt: 9_000 });
    // The already-revoked row keeps its original reason.
    expect(
      getDb()
        .prepare("SELECT revokedReason FROM webhook_registrations WHERE name = ?")
        .get(second.name),
    ).toMatchObject({ revokedReason: "explicit" });
    expect(revokeWebhooksForRun("run_never")).toBe(0);
  });
});

describe("the rows outlive the connection", () => {
  it("a registration is still active after the store reopens", () => {
    const { name } = ok({ expiryMs: 3_600_000 });
    closeDb();
    expect(lookupActiveWebhook(name)?.name).toBe(name);
  });

  it("a damaged contentTypes column reads as 'accept any', never as a crash", () => {
    const { name } = ok({ contentTypes: ["application/json"] });
    getDb()
      .prepare("UPDATE webhook_registrations SET contentTypes = ? WHERE name = ?")
      .run("{not json", name);
    expect(lookupActiveWebhook(name)!.contentTypes).toEqual([]);
  });
});
