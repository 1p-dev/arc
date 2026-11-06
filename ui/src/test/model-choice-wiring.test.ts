import { describe, expect, it } from "vitest";
import {
  getModelCatalogRevision,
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

  it("bumps the revision, and tells every reader, on reconnect, config, routing-table and cooldown events", () => {
    const client = fakeClient();
    const unwire = wireModelChoiceEvents(client);
    let heard = 0;
    const unsubscribe = subscribeModelCatalogRevision(() => {
      heard += 1;
    });
    const start = getModelCatalogRevision();

    client.status("connected");
    client.emit("config.changed", { reasons: ["catalog:providers.setEnabled"] });
    client.emit("routing.event", { type: "route.table_updated" });
    client.emit("cooldowns.changed", { type: "set" });
    expect(getModelCatalogRevision() - start).toBe(4);
    expect(heard).toBe(4);

    client.status("reconnecting");
    client.emit("routing.event", { type: "route.resolved" });
    client.emit("sessions.changed", {});
    expect(getModelCatalogRevision() - start).toBe(4);

    unsubscribe();
    unwire();
    client.emit("config.changed", {});
    expect(getModelCatalogRevision() - start).toBe(4);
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
