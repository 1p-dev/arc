import { afterEach, describe, expect, it, vi } from "vitest";
import {
  configChangeMovesModelChoice,
  getModelCatalogRevision,
  MODEL_CHOICE_COALESCE_MS,
  routingEventInvalidatesModelCatalog,
  subscribeModelCatalogRevision,
  wireModelChoiceEvents,
} from "@/gateway/modelCatalogRevision";
import { serverPinToRestore } from "@/lib/sessionPinSync";

/**
 * The one list of gateway events that move a chat's model or effort choice
 * (private-repo/1p/plans/ui-shell/ B57), and the rule for a pin the server reports.
 */
function fakeClient() {
  const handlers = new Map<string, Set<(payload: unknown) => void>>();
  const status = new Set<(s: string) => void>();
  return {
    on(event: string, handler: (payload: unknown) => void) {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event)!.add(handler);
      return () => handlers.get(event)?.delete(handler);
    },
    onStatus(handler: (s: string) => void) {
      status.add(handler);
      return () => status.delete(handler);
    },
    emit(event: string, payload: unknown = {}) {
      for (const handler of handlers.get(event) ?? []) handler(payload);
    },
    status(s: string) {
      for (const handler of status) handler(s);
    },
  };
}

describe("which gateway events move the model choice", () => {
  it("counts the table-shaped routing events and nothing per message or advisory", () => {
    for (const type of ["route.table_updated", "route.rule_pruned", "route.model_unavailable"]) {
      expect(routingEventInvalidatesModelCatalog({ type }), type).toBe(true);
    }
    for (const type of [
      "route.resolved",
      "route.activated",
      "route.deactivated",
      "route.capability_warning",
      "route.compile_problem",
      "route.migration_failed",
      "route.quarantine_fail_open",
    ]) {
      expect(routingEventInvalidatesModelCatalog({ type }), type).toBe(false);
    }
    expect(routingEventInvalidatesModelCatalog(undefined)).toBe(false);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("bumps the revision, and tells every reader, on reconnect, config, routing-table and cooldown events", () => {
    vi.useFakeTimers();
    const client = fakeClient();
    const unwire = wireModelChoiceEvents(client);
    let heard = 0;
    const unsubscribe = subscribeModelCatalogRevision(() => {
      heard += 1;
    });
    const start = getModelCatalogRevision();

    // A reconnect bumps at once.
    client.status("connected");
    expect(getModelCatalogRevision() - start).toBe(1);

    for (const fire of [
      () => client.emit("config.changed", { reasons: ["catalog:providers.setEnabled"] }),
      () => client.emit("routing.event", { type: "route.table_updated" }),
      () => client.emit("cooldowns.changed", { type: "set" }),
    ]) {
      const before = getModelCatalogRevision();
      fire();
      expect(getModelCatalogRevision()).toBe(before);
      vi.advanceTimersByTime(MODEL_CHOICE_COALESCE_MS);
      expect(getModelCatalogRevision()).toBe(before + 1);
    }
    expect(heard).toBe(4);

    client.status("reconnecting");
    client.emit("routing.event", { type: "route.resolved" });
    client.emit("sessions.changed", {});
    vi.advanceTimersByTime(MODEL_CHOICE_COALESCE_MS * 3);
    expect(getModelCatalogRevision() - start).toBe(4);

    unsubscribe();
    unwire();
    client.emit("config.changed", {});
    vi.advanceTimersByTime(MODEL_CHOICE_COALESCE_MS * 3);
    expect(getModelCatalogRevision() - start).toBe(4);
  });

  it("gathers a burst of events into one bump, and still bumps within the cap during a steady stream", () => {
    vi.useFakeTimers();
    const client = fakeClient();
    const unwire = wireModelChoiceEvents(client);
    const start = getModelCatalogRevision();

    // One provider edit plus a usage read that moves 20 accounts' cooldowns.
    client.emit("config.changed", { changedPaths: ["models.providers.x"], hot: true });
    client.emit("config.changed", { reasons: ["models.providers.x"] });
    for (let i = 0; i < 20; i += 1) client.emit("cooldowns.changed", { type: "set", profileId: `p${i}` });
    vi.advanceTimersByTime(MODEL_CHOICE_COALESCE_MS);
    expect(getModelCatalogRevision() - start).toBe(1);

    // An event every 100 ms for 5 s: one bump per window, not never and not 50 times.
    for (let t = 0; t < 5_000; t += 100) {
      client.emit("cooldowns.changed", { type: "set" });
      vi.advanceTimersByTime(100);
    }
    vi.advanceTimersByTime(MODEL_CHOICE_COALESCE_MS);
    const bumps = getModelCatalogRevision() - start - 1;
    expect(bumps).toBeGreaterThanOrEqual(Math.floor(5_000 / MODEL_CHOICE_COALESCE_MS) - 1);
    expect(bumps).toBeLessThanOrEqual(Math.ceil(5_000 / MODEL_CHOICE_COALESCE_MS) + 1);

    // A reconnect folds a waiting bump into its own.
    client.emit("cooldowns.changed", { type: "set" });
    const beforeReconnect = getModelCatalogRevision();
    client.status("connected");
    vi.advanceTimersByTime(MODEL_CHOICE_COALESCE_MS * 3);
    expect(getModelCatalogRevision()).toBe(beforeReconnect + 1);
    unwire();
  });

  it("ignores a config change that touches no model, agent, credential or routing path", () => {
    vi.useFakeTimers();
    const client = fakeClient();
    const unwire = wireModelChoiceEvents(client);
    const start = getModelCatalogRevision();
    client.emit("config.changed", { reasons: ["cron.jobs", "hooks.gmail", "resources.limits"] });
    client.emit("config.changed", { changedPaths: ["ui.theme", "channels.email"], hot: true });
    client.emit("config.changed", { reasons: [] });
    vi.advanceTimersByTime(MODEL_CHOICE_COALESCE_MS * 3);
    expect(getModelCatalogRevision()).toBe(start);
    unwire();
  });

  it("reads which config changes move the model choice from their reasons and paths", () => {
    for (const payload of [
      { reasons: ["catalog:flush"] },
      { reasons: ["auth:providers.changed"] },
      { reasons: ["models.providers.openai"] },
      { reasons: ["agents.defaults.models"] },
      { changedPaths: ["routing.rules"], hot: true },
      { changedPaths: ["env.vars.OPENAI_API_KEY"], hot: true },
      { changedPaths: ["auth.profiles.x"], hot: true },
      {},
      undefined,
    ]) {
      expect(configChangeMovesModelChoice(payload), JSON.stringify(payload)).toBe(true);
    }
    for (const payload of [
      { reasons: ["cron"] },
      { reasons: ["hooks.gmail", "browser.profiles"] },
      { changedPaths: ["ui.sidebar", "logging.level"], hot: true },
      { reasons: [] },
    ]) {
      expect(configChangeMovesModelChoice(payload), JSON.stringify(payload)).toBe(false);
    }
  });
});

describe("a pin the server reports", () => {
  it("fills an empty picker on the first report, never overwriting an early pick", () => {
    expect(serverPinToRestore({ firstForSession: true, previous: null, next: "p/a", shown: null })).toBe("p/a");
    expect(serverPinToRestore({ firstForSession: true, previous: null, next: "p/a", shown: "p/b" })).toBeUndefined();
    expect(serverPinToRestore({ firstForSession: true, previous: null, next: null, shown: null })).toBeUndefined();
  });

  it("follows a change made elsewhere, a clear included", () => {
    expect(serverPinToRestore({ firstForSession: false, previous: "p/a", next: "p/b", shown: "p/a" })).toBe("p/b");
    expect(serverPinToRestore({ firstForSession: false, previous: "p/a", next: null, shown: "p/a" })).toBeNull();
    expect(serverPinToRestore({ firstForSession: false, previous: null, next: "p/b", shown: null })).toBe("p/b");
  });

  it("leaves an unchanged pin, and a pick of this tab still waiting for its reply, alone", () => {
    expect(serverPinToRestore({ firstForSession: false, previous: "p/a", next: "p/a", shown: "p/a" })).toBeUndefined();
    expect(serverPinToRestore({ firstForSession: false, previous: "p/a", next: "p/b", shown: "p/c" })).toBeUndefined();
    expect(
      serverPinToRestore({ firstForSession: false, previous: "p/a", next: "p/b", shown: "p/c", pickPending: true }),
    ).toBeUndefined();
  });

  it("confirms the pin the picker already shows, so the session's level describes it", () => {
    // A new chat's pick rides its first message, which has no patch reply:
    // the read-back after the first turn is its only confirmation.
    expect(serverPinToRestore({ firstForSession: false, previous: null, next: "p/x", shown: "p/x" })).toBe("p/x");
    expect(serverPinToRestore({ firstForSession: true, previous: null, next: "p/x", shown: "p/x" })).toBe("p/x");
    // A pick of this tab the server now holds.
    expect(serverPinToRestore({ firstForSession: false, previous: "p/a", next: "p/c", shown: "p/c" })).toBe("p/c");
  });

  it("lands a sticky promotion during a new chat's first run, once the pick has gone with the message", () => {
    // No server baseline yet (the first message's overrides are never read
    // back before the run), the pick is sent, the run promotes a fallback.
    expect(
      serverPinToRestore({ firstForSession: false, previous: null, next: "p/z", shown: "p/x", pickPending: false }),
    ).toBe("p/z");
    // Still drafted or queued: the pick stays until its own reply.
    expect(
      serverPinToRestore({ firstForSession: false, previous: null, next: "p/z", shown: "p/x", pickPending: true }),
    ).toBeUndefined();
  });
});
