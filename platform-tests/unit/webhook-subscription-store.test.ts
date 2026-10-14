/**
 * Characterisation pins for the subscription registry (chunk 17, series 17b).
 * The module had NO test naming any of its six exports; only its pure
 * companion `subscriptionConsumers.ts` was covered.
 *
 * `subscription_registrations` is what turns an inbound event into a call:
 * every row is a standing instruction to fire a consumer, so the identity rule
 * (what counts as "the same subscription") decides whether re-registering on
 * every boot accumulates duplicates and fires a consumer N times.
 *
 * The subject is `runtime/src/flowdown/ingress/subscriptions.ts`; plugin
 * modules reach it through the `player-one/plugin-sdk/player-one-flowdown` seam.
 */

import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { closeOrchestrationDb as closeDb, getOrchestrationDb as getDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import {
  listSubscriptions,
  recordSubscriptionFire,
  registerSubscription,
  unregisterSubscription,
  unregisterSubscriptionsByOwnerTag,
} from "../../runtime/src/flowdown/ingress/subscriptions.js";

let tmpDb: string;

beforeEach(() => {
  const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "sub-store-"));
  tmpDb = nodePath.join(dir, "test.db");
  setDbPathForTests(tmpDb);
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  try {
    nodeFs.rmSync(nodePath.dirname(tmpDb), { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

const callback = { kind: "callback", id: "cb_1" } as const;
const topic = { kind: "event", topic: "t_1" } as const;

describe("registerSubscription", () => {
  it("rejects a missing eventType or consumer by throwing", () => {
    expect(() => registerSubscription({ eventType: "", consumer: callback })).toThrow(
      "eventType is required",
    );
    expect(() =>
      registerSubscription({ eventType: "webhook.fired", consumer: undefined as never }),
    ).toThrow("consumer is required");
  });

  it("writes a sub_-prefixed row with the defaults the ingress reads", () => {
    const row = registerSubscription({ eventType: "webhook.fired", consumer: callback });
    expect(row.id).toMatch(/^sub_[0-9a-f]{16}$/);
    expect(row).toMatchObject({
      eventType: "webhook.fired",
      filter: {},
      consumer: callback,
      ownerTag: null,
      enabled: true,
      fireCount: 0,
      lastFiredAt: null,
    });
    expect(row.createdAt).toBe(row.updatedAt);
  });

  it("is idempotent on eventType + consumer + filter, so a re-register does not duplicate", () => {
    // This is the property that keeps a boot-time registration from firing a
    // consumer once per restart.
    const first = registerSubscription({
      eventType: "webhook.fired",
      consumer: callback,
      filter: { name: "hook" },
    });
    const again = registerSubscription({
      eventType: "webhook.fired",
      consumer: callback,
      filter: { name: "hook" },
    });
    expect(again.id).toBe(first.id);
    expect(listSubscriptions()).toHaveLength(1);
  });

  it("treats a different filter, event type or consumer as a different subscription", () => {
    const base = registerSubscription({ eventType: "webhook.fired", consumer: callback });
    const otherFilter = registerSubscription({
      eventType: "webhook.fired",
      consumer: callback,
      filter: { name: "hook" },
    });
    const otherEvent = registerSubscription({ eventType: "timer.fired", consumer: callback });
    const otherConsumer = registerSubscription({ eventType: "webhook.fired", consumer: topic });
    expect(new Set([base.id, otherFilter.id, otherEvent.id, otherConsumer.id]).size).toBe(4);
  });

  it("re-registering flips enabled in both directions and touches updatedAt", () => {
    const first = registerSubscription({ eventType: "webhook.fired", consumer: callback });
    expect(first.enabled).toBe(true);

    const disabled = registerSubscription({
      eventType: "webhook.fired",
      consumer: callback,
      enabled: false,
    });
    expect(disabled.id).toBe(first.id);
    expect(disabled.enabled).toBe(false);
    expect(disabled.updatedAt).toBeGreaterThanOrEqual(first.updatedAt);

    const reEnabled = registerSubscription({ eventType: "webhook.fired", consumer: callback });
    expect(reEnabled.id).toBe(first.id);
    expect(reEnabled.enabled).toBe(true);
  });

  it("stores a disabled row on first registration when asked", () => {
    const row = registerSubscription({
      eventType: "webhook.fired",
      consumer: callback,
      enabled: false,
      ownerTag: "owner_a",
    });
    expect(row.enabled).toBe(false);
    expect(row.ownerTag).toBe("owner_a");
  });
});

describe("listSubscriptions", () => {
  it("returns only enabled rows unless asked otherwise", () => {
    const on = registerSubscription({ eventType: "a", consumer: callback });
    const off = registerSubscription({ eventType: "b", consumer: callback, enabled: false });
    expect(listSubscriptions().map((row) => row.id)).toEqual([on.id]);
    // enabledOnly is defaulted by `!== false`, so only an explicit false widens it.
    expect(listSubscriptions({ enabledOnly: false }).map((row) => row.id).sort()).toEqual(
      [on.id, off.id].sort(),
    );
    expect(listSubscriptions({ enabledOnly: true }).map((row) => row.id)).toEqual([on.id]);
  });

  it("filters by event type and owner tag, and returns rows in creation order", () => {
    const first = registerSubscription({ eventType: "a", consumer: callback, ownerTag: "o1" });
    const second = registerSubscription({ eventType: "a", consumer: topic, ownerTag: "o2" });
    registerSubscription({ eventType: "b", consumer: callback, ownerTag: "o1" });

    expect(listSubscriptions({ eventType: "a" }).map((row) => row.id)).toEqual([
      first.id,
      second.id,
    ]);
    expect(listSubscriptions({ ownerTag: "o1" })).toHaveLength(2);
    expect(listSubscriptions({ eventType: "a", ownerTag: "o1" }).map((row) => row.id)).toEqual([
      first.id,
    ]);
  });

  it("hydrates the consumer and the filter back into objects", () => {
    registerSubscription({
      eventType: "a",
      consumer: topic,
      filter: { name: "hook", nested: { n: 1 } },
    });
    const [row] = listSubscriptions();
    expect(row.consumer).toEqual(topic);
    expect(row.filter).toEqual({ name: "hook", nested: { n: 1 } });
  });

  it("reads a damaged filter column as 'match anything', never as a crash", () => {
    const row = registerSubscription({ eventType: "a", consumer: callback, filter: { x: 1 } });
    getDb()
      .prepare("UPDATE subscription_registrations SET filter = ? WHERE id = ?")
      .run("{not json", row.id);
    expect(listSubscriptions()[0].filter).toEqual({});
  });
});

describe("removal and counters", () => {
  it("unregisterSubscription reports whether it removed anything", () => {
    const row = registerSubscription({ eventType: "a", consumer: callback });
    expect(unregisterSubscription(row.id)).toBe(true);
    expect(unregisterSubscription(row.id)).toBe(false);
    expect(listSubscriptions()).toEqual([]);
  });

  it("unregisterSubscriptionsByOwnerTag removes a subsystem's rows and counts them", () => {
    registerSubscription({ eventType: "a", consumer: callback, ownerTag: "reloading" });
    registerSubscription({ eventType: "b", consumer: topic, ownerTag: "reloading" });
    const kept = registerSubscription({ eventType: "c", consumer: callback, ownerTag: "other" });

    expect(unregisterSubscriptionsByOwnerTag("reloading")).toBe(2);
    expect(listSubscriptions().map((row) => row.id)).toEqual([kept.id]);
    expect(unregisterSubscriptionsByOwnerTag("reloading")).toBe(0);
  });

  it("does not remove untagged rows when clearing a tag", () => {
    // Control: `ownerTag = ?` must not match NULL.
    const untagged = registerSubscription({ eventType: "a", consumer: callback });
    expect(unregisterSubscriptionsByOwnerTag("anything")).toBe(0);
    expect(listSubscriptions().map((row) => row.id)).toEqual([untagged.id]);
  });

  it("recordSubscriptionFire bumps the count and the timestamp", () => {
    const row = registerSubscription({ eventType: "a", consumer: callback });
    recordSubscriptionFire(row.id, 1_000);
    recordSubscriptionFire(row.id, 2_000);
    const [after] = listSubscriptions();
    expect(after.fireCount).toBe(2);
    expect(after.lastFiredAt).toBe(2_000);
  });
});

describe("the rows outlive the connection", () => {
  it("a subscription registered before a close is still there afterwards", () => {
    const row = registerSubscription({ eventType: "a", consumer: topic, ownerTag: "o" });
    closeDb();
    expect(listSubscriptions().map((entry) => entry.id)).toEqual([row.id]);
  });
});
