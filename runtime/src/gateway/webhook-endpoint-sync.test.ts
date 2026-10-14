// Ticket 2408: the Webhooks page kept listing the built-in endpoints as "On" after
// hooks were turned off, because the reconcile bailed out early to avoid mass-
// revoking operator config. Operators then chased a "broken" endpoint that was
// really a disabled subsystem. Rows must survive the toggle but stop claiming to
// be live, and must come back when hooks are switched on again.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { getEndpointByName, listActiveEndpointsBySource } from "../infra/webhook-endpoints.js";
import { reconcileWebhookEndpointsFromConfig } from "./webhook-endpoint-sync.js";

const withHooks = (enabled: boolean): PlayerOneConfig =>
  ({
    hooks: {
      enabled,
      token: "hook-secret",
      mappings: [{ match: { path: "thrivecart" }, action: "agent", agentId: "main" }],
    },
  }) as unknown as PlayerOneConfig;

describe("reconcileWebhookEndpointsFromConfig (hooks enable/disable)", () => {
  beforeEach(() => setOrchestrationDbPathForTests(":memory:"));
  afterEach(() => setOrchestrationDbPathForTests(null));

  it("registers the built-ins and operator mappings as enabled rows when hooks are on", () => {
    reconcileWebhookEndpointsFromConfig(withHooks(true));

    expect(getEndpointByName("wake")?.enabled).toBe(true);
    expect(getEndpointByName("agent")?.enabled).toBe(true);
    expect(getEndpointByName("thrivecart")?.enabled).toBe(true);
  });

  it("disables rather than revokes the rows when hooks are turned off", () => {
    reconcileWebhookEndpointsFromConfig(withHooks(true));
    reconcileWebhookEndpointsFromConfig(withHooks(false));

    // Still present (a toggle must not destroy operator config)...
    const rows = listActiveEndpointsBySource("config");
    expect(rows.map((r) => r.name).toSorted()).toEqual(["agent", "thrivecart", "wake"]);
    // ...but no longer advertising themselves as live.
    expect(rows.every((r) => r.enabled === false)).toBe(true);
    expect(rows.every((r) => r.revokedAt === null)).toBe(true);
  });

  it("re-enables the rows when hooks are switched back on", () => {
    reconcileWebhookEndpointsFromConfig(withHooks(true));
    reconcileWebhookEndpointsFromConfig(withHooks(false));
    reconcileWebhookEndpointsFromConfig(withHooks(true));

    // upsert leaves `enabled` untouched, so this only passes because the reconcile
    // switches the rows back on explicitly.
    expect(listActiveEndpointsBySource("config").every((r) => r.enabled === true)).toBe(true);
  });
});
