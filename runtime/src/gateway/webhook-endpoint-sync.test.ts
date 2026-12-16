// Ticket 2408: the Webhooks page kept listing the built-in endpoints as "On" after
// hooks were turned off, because the reconcile bailed out early to avoid mass-
// revoking operator config. Operators then chased a "broken" endpoint that was
// really a disabled subsystem. Rows must survive the toggle but stop claiming to
// be live, and must come back when hooks are switched on again.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { getEndpointByName, listActiveEndpointsBySource, setEndpointEnabled } from "../infra/webhook-endpoints.js";
import { getOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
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

    // Rows switched off solely by a hooks-off pass come back when hooks turn back on.
    expect(listActiveEndpointsBySource("config").every((r) => r.enabled === true)).toBe(true);
  });

  it("keeps an operator-disabled config webhook disabled across boot and hooks reload", () => {
    reconcileWebhookEndpointsFromConfig(withHooks(true));
    const thrivecart = getEndpointByName("thrivecart");
    const wake = getEndpointByName("wake");
    expect(thrivecart?.enabled).toBe(true);
    expect(wake?.enabled).toBe(true);

    expect(setEndpointEnabled(thrivecart!.id, false)).toBe(true);
    expect(setEndpointEnabled(wake!.id, false)).toBe(true);

    // Subsequent boot / config reload with hooks enabled must preserve the operator disable.
    reconcileWebhookEndpointsFromConfig(withHooks(true));

    expect(getEndpointByName("thrivecart")).toMatchObject({ enabled: false, disabledReason: "operator" });
    expect(getEndpointByName("wake")).toMatchObject({ enabled: false, disabledReason: "operator" });
    expect(getEndpointByName("agent")?.enabled).toBe(true);
  });

  it("keeps an operator-disabled config webhook disabled across a hooks off-then-on cycle", () => {
    reconcileWebhookEndpointsFromConfig(withHooks(true));
    const thrivecart = getEndpointByName("thrivecart");
    expect(setEndpointEnabled(thrivecart!.id, false)).toBe(true);

    reconcileWebhookEndpointsFromConfig(withHooks(false));
    expect(getEndpointByName("agent")).toMatchObject({ enabled: false, disabledReason: "hooks_disabled" });
    expect(getEndpointByName("thrivecart")).toMatchObject({ enabled: false, disabledReason: "operator" });

    reconcileWebhookEndpointsFromConfig(withHooks(true));
    expect(getEndpointByName("agent")).toMatchObject({ enabled: true, disabledReason: null });
    expect(getEndpointByName("wake")).toMatchObject({ enabled: true, disabledReason: null });
    expect(getEndpointByName("thrivecart")).toMatchObject({ enabled: false, disabledReason: "operator" });
  });

  it("keeps a pre-migration disabled row with null disabledReason disabled across reconcile", () => {
    reconcileWebhookEndpointsFromConfig(withHooks(true));
    const thrivecart = getEndpointByName("thrivecart");
    getOrchestrationDb()
      .prepare("UPDATE webhook_endpoints SET enabled = 0, disabledReason = NULL WHERE id = ?")
      .run(thrivecart!.id);

    reconcileWebhookEndpointsFromConfig(withHooks(true));

    expect(getEndpointByName("thrivecart")?.enabled).toBe(false);
  });
});
