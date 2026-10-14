// CRUD over subscription_registrations.
//
// Two callers:
//   - Other plugins / subsystems via the in-process API
//     (registerSubscription / unregisterSubscription).
//   - The six RPC verbs webhookVerbs.ts registers: webhook.list,
//     webhook.register, webhook.revoke, webhook.setEnabled,
//     webhook.endpoint.revoke and webhook.consumer.revoke. (webhook.create is
//     a seventh webhook verb but a gateway-native one, handled in
//     src/gateway/server-methods/webhooks.ts, and it does not read this store.)
//
// Keeping CRUD here so subscription-consumers.ts can stay pure of DB
// concerns and remain easy to unit-test.

import { randomBytes } from "node:crypto";
import { getOrchestrationDb as getDb, sqlParams } from "../../player-one-db/orchestration-store.js";
import { type Consumer, consumerKey, parseConsumer } from "./subscription-consumers.js";

export type SubscriptionFilter = Record<string, unknown>;

export type SubscriptionRow = {
  id: string;
  eventType: string;
  filter: SubscriptionFilter;
  consumer: Consumer;
  ownerTag: string | null;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
  lastFiredAt: number | null;
  fireCount: number;
};

export type RegisterSubscriptionInput = {
  eventType: string;
  filter?: SubscriptionFilter;
  consumer: Consumer;
  ownerTag?: string;
  enabled?: boolean;
};

/**
 * Register a non-flow subscription. Returns the row id; pass it to
 * unregisterSubscription to remove. Idempotent on (eventType, consumerKey,
 * filterJson) — re-registering the exact same subscription returns the
 * existing id rather than creating a duplicate.
 */
export function registerSubscription(input: RegisterSubscriptionInput): SubscriptionRow {
  if (!input.eventType || typeof input.eventType !== "string") {
    throw new Error("eventType is required");
  }
  if (!input.consumer || typeof input.consumer !== "object") {
    throw new Error("consumer is required");
  }
  const filterJson = JSON.stringify(input.filter ?? {});
  const consumerJson = JSON.stringify(input.consumer);
  const key = consumerKey(input.consumer);
  const now = Date.now();

  const existing = getDb()
    .prepare(
      `SELECT id, eventType, filter, consumer, ownerTag, enabled, createdAt, updatedAt, lastFiredAt, fireCount
       FROM subscription_registrations
       WHERE eventType = ? AND consumerKey = ? AND filter = ?`,
    )
    .get(input.eventType, key, filterJson) as RawRow | undefined;
  if (existing) {
    if (input.enabled === false && existing.enabled === 1) {
      getDb()
        .prepare(`UPDATE subscription_registrations SET enabled = 0, updatedAt = ? WHERE id = ?`)
        .run(now, existing.id);
      existing.enabled = 0;
      existing.updatedAt = now;
    } else if (input.enabled !== false && existing.enabled === 0) {
      getDb()
        .prepare(`UPDATE subscription_registrations SET enabled = 1, updatedAt = ? WHERE id = ?`)
        .run(now, existing.id);
      existing.enabled = 1;
      existing.updatedAt = now;
    }
    return hydrate(existing);
  }

  const id = `sub_${randomBytes(8).toString("hex")}`;
  getDb()
    .prepare(
      `INSERT INTO subscription_registrations
       (id, eventType, filter, consumer, consumerKey, ownerTag, enabled, createdAt, updatedAt, fireCount)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
    )
    .run(
      id,
      input.eventType,
      filterJson,
      consumerJson,
      key,
      input.ownerTag ?? null,
      input.enabled === false ? 0 : 1,
      now,
      now,
    );

  return {
    id,
    eventType: input.eventType,
    filter: input.filter ?? {},
    consumer: input.consumer,
    ownerTag: input.ownerTag ?? null,
    enabled: input.enabled !== false,
    createdAt: now,
    updatedAt: now,
    lastFiredAt: null,
    fireCount: 0,
  };
}

export function unregisterSubscription(id: string): boolean {
  const result = getDb().prepare(`DELETE FROM subscription_registrations WHERE id = ?`).run(id);
  return result.changes > 0;
}

export function unregisterSubscriptionsByOwnerTag(ownerTag: string): number {
  const result = getDb().prepare(`DELETE FROM subscription_registrations WHERE ownerTag = ?`).run(ownerTag);
  return Number(result.changes ?? 0);
}

export function listSubscriptions(
  opts: { eventType?: string; ownerTag?: string; enabledOnly?: boolean } = {},
): SubscriptionRow[] {
  const conditions: string[] = [];
  const params: unknown[] = [];
  if (opts.eventType) {
    conditions.push("eventType = ?");
    params.push(opts.eventType);
  }
  if (opts.ownerTag) {
    conditions.push("ownerTag = ?");
    params.push(opts.ownerTag);
  }
  if (opts.enabledOnly !== false) {
    conditions.push("enabled = 1");
  }
  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const rows = getDb()
    .prepare(
      `SELECT id, eventType, filter, consumer, ownerTag, enabled, createdAt, updatedAt, lastFiredAt, fireCount
       FROM subscription_registrations ${where} ORDER BY createdAt`,
    )
    .all(...sqlParams(...params)) as RawRow[];
  return rows.map(hydrate);
}

/** Bump fire counters after a successful fire. */
export function recordSubscriptionFire(id: string, nowMs: number = Date.now()): void {
  getDb()
    .prepare(
      `UPDATE subscription_registrations
       SET fireCount = fireCount + 1, lastFiredAt = ?
       WHERE id = ?`,
    )
    .run(nowMs, id);
}

// ---------------------------------------------------------------------------

type RawRow = {
  id: string;
  eventType: string;
  filter: string;
  consumer: string;
  ownerTag: string | null;
  enabled: number;
  createdAt: number;
  updatedAt: number;
  lastFiredAt: number | null;
  fireCount: number;
};

function hydrate(row: RawRow): SubscriptionRow {
  return {
    id: row.id,
    eventType: row.eventType,
    filter: safeJsonObject(row.filter),
    consumer: parseConsumer(row.consumer),
    ownerTag: row.ownerTag,
    enabled: row.enabled === 1,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    lastFiredAt: row.lastFiredAt,
    fireCount: row.fireCount,
  };
}

function safeJsonObject(s: string): SubscriptionFilter {
  try {
    const parsed = JSON.parse(s);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as SubscriptionFilter;
    }
  } catch {
    // fall through
  }
  return {};
}
